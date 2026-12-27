// Package leader runs a function on exactly one replica of a service at a time, using a Postgres
// session advisory lock (docs/PRODUCT_SPEC.md section 6.5).
//
// Every replica opens its own connection and calls pg_try_advisory_lock(key). Postgres grants the lock
// to one connection; the others ask again every CheckInterval. The lock belongs to the
// connection, so when the leader's process or connection dies, Postgres releases it and the next
// replica to ask is the new leader.
//
// The blocking pg_advisory_lock(key) would need no polling, but a waiting statement keeps its snapshot
// open. VACUUM then can't remove any row, in any table, that died after the standby began to wait, and
// a standby waits for as long as the leader works: days. In a load test, monitor_state grew to 340 MB
// for 4,000 rows this way.
//
// Asking costs little, but not nothing: at four times a second each standby used about 0.006 CPU, all day.
// So it asks once per CheckInterval.
//
// Step-down: while leading, the elector checks its lock connection every CheckInterval. If a
// check fails, the lock may already belong to another replica, so the leader's context is
// cancelled at once. Work done during that short overlap must be idempotent, which every write in
// Keepalive is.
//
// Timings, all derived from CheckInterval (I, default 1 s) so they can't be set inconsistently:
//   - A health check may take up to 2I. Shorter would hand over leadership on any brief database
//     stall: on a timeout pgx closes the connection, and that releases the lock.
//   - Postgres ends the lock session after 5I without a query (idle_session_timeout). A leader that
//     froze or lost its network keeps its connection open but silent, and without this Postgres
//     would keep the lock until TCP keepalive gives up, about 2 hours. A healthy leader queries
//     every I, so it never comes close.
//   - A standby asks every I, so it takes over at most that much later than the lock is free. An
//     attempt may take up to 2I, then the standby connects again. A longer limit would accept a lock that
//     Postgres granted long ago and may end (5I) before the first health check notices a cut network.
//   - Safety: a leader cut off from Postgres steps down after at most I + 2I = 3I, before Postgres
//     releases its lock at 5I, so the next leader doesn't start while the old one still works.
package leader

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
)

// Lock keys. Each service that elects a leader has its own key.
const (
	SchedulerLockKey int64 = 7201001
	EvaluatorLockKey int64 = 7201002
)

type Options struct {
	CheckInterval time.Duration // default 1 s, at least 1 ms: health check of the lock connection; sets the other timings (see package doc)
	RetryDelay    time.Duration // default 1 s: wait before campaigning again
	Logger        *slog.Logger  // default slog.Default()
}

type Elector struct {
	connString string
	key        int64
	opts       Options
	leader     atomic.Bool
}

func New(connString string, key int64, opts Options) *Elector {
	if opts.CheckInterval <= 0 {
		opts.CheckInterval = time.Second
	}
	// The Postgres settings derived from it are whole milliseconds, and 0 turns them off.
	opts.CheckInterval = max(opts.CheckInterval, time.Millisecond)
	if opts.RetryDelay <= 0 {
		opts.RetryDelay = time.Second
	}
	if opts.Logger == nil {
		opts.Logger = slog.Default()
	}
	opts.Logger = opts.Logger.With("lock_key", key)
	return &Elector{connString: connString, key: key, opts: opts}
}

// IsLeader reports whether this replica currently holds the lock (for metrics and health checks;
// the code that must only run on the leader belongs in Run's lead function).
func (e *Elector) IsLeader() bool { return e.leader.Load() }

// Run campaigns until ctx is done and returns ctx.Err(). Each time this replica wins, it calls lead
// with a context that is cancelled when the lock connection fails its check or ctx is done; Run
// waits for lead to return before campaigning again, so one replica never runs lead twice at once.
func (e *Elector) Run(ctx context.Context, lead func(ctx context.Context)) error {
	for {
		if err := e.campaign(ctx, lead); err != nil && ctx.Err() == nil {
			e.opts.Logger.Warn("leader election failed, retrying", "err", err, "retry_in", e.opts.RetryDelay)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(e.opts.RetryDelay):
		}
	}
}

// campaign waits for the lock on a fresh connection, runs lead while holding it, and closes the
// connection afterwards, which is what releases the lock.
func (e *Elector) campaign(ctx context.Context, lead func(ctx context.Context)) error {
	conn, err := e.connect(ctx)
	if err != nil {
		return err
	}
	defer func() {
		// Close with its own short timeout: ctx may be cancelled already, and a broken network
		// must not block shutdown. If Close can't reach Postgres, the server still releases the
		// lock once it notices the connection is gone.
		closeCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = conn.Close(closeCtx)
	}()

	if err := e.waitForLock(ctx, conn); err != nil {
		return err
	}

	e.leader.Store(true)
	defer e.leader.Store(false)
	e.opts.Logger.Info("became leader")

	leadCtx, stepDown := context.WithCancel(ctx)
	defer stepDown()
	var wg sync.WaitGroup
	wg.Go(func() { e.watch(leadCtx, conn, stepDown) })

	lead(leadCtx)
	stepDown()
	wg.Wait() // the watcher uses conn; it must stop before the deferred Close
	e.opts.Logger.Info("stopped leading", "reason", context.Cause(leadCtx))
	return nil
}

// waitForLock asks for the lock until it has it. It never waits inside Postgres (see the package doc).
func (e *Elector) waitForLock(ctx context.Context, conn *pgx.Conn) error {
	ticker := time.NewTicker(e.opts.CheckInterval)
	defer ticker.Stop()
	for {
		// If an attempt times out, pgx closes the connection. That also gives back a lock whose answer was lost.
		tryCtx, cancel := context.WithTimeout(ctx, 2*e.opts.CheckInterval)
		var got bool
		err := conn.QueryRow(tryCtx, "SELECT pg_try_advisory_lock($1)", e.key).Scan(&got)
		cancel()
		if err != nil || got {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// watch checks the lock connection every CheckInterval and steps down on the first failure.
func (e *Elector) watch(ctx context.Context, conn *pgx.Conn, stepDown context.CancelFunc) {
	checkTimeout := 2 * e.opts.CheckInterval
	ticker := time.NewTicker(e.opts.CheckInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		checkCtx, cancel := context.WithTimeout(ctx, checkTimeout)
		_, err := conn.Exec(checkCtx, "SELECT 1")
		cancel()
		if err != nil && ctx.Err() == nil {
			e.opts.Logger.Error("lock connection failed its check: stepping down", "err", err)
			stepDown()
			return
		}
	}
}

func (e *Elector) connect(ctx context.Context) (*pgx.Conn, error) {
	cfg, err := pgx.ParseConfig(e.connString)
	if err != nil {
		return nil, err
	}
	if _, ok := cfg.RuntimeParams["application_name"]; !ok {
		cfg.RuntimeParams["application_name"] = "ka-leader" // visible in pg_stat_activity
	}
	conn, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	// Session settings for the lock connection. SET overrides anything inherited from the role,
	// the database or the connection string.
	//   - statement_timeout: off. The timeouts of this package decide when a connection is given up.
	//   - idle_session_timeout: see the package doc. It also ends the session of a standby whose machine is gone.
	interval := e.opts.CheckInterval.Milliseconds()
	settings := fmt.Sprintf(`SET statement_timeout = 0; SET idle_session_timeout = %d`, 5*interval)
	if _, err := conn.Exec(ctx, settings); err != nil {
		_ = conn.Close(context.Background())
		return nil, err
	}
	return conn, nil
}
