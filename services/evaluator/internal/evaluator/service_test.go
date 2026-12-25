package evaluator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// testEnv is one test's world: an owner pool for fixtures, the evaluator's own pool, Redis and
// stream names unique to the test.
type testEnv struct {
	owner, pool          *pgxpool.Pool
	rdb                  *redis.Client
	stream, dead, events string
}

func newEnv(t *testing.T) *testEnv {
	t.Helper()
	return &testEnv{
		owner:  dbtest.Pool(t),
		pool:   dbtest.PoolAs(t, "ka_evaluator_svc"),
		rdb:    dbtest.Redis(t),
		stream: dbtest.Key(t, "results"),
		dead:   dbtest.Key(t, "dead"),
		events: dbtest.Key(t, "events"),
	}
}

func (e *testEnv) consumer(name string) *Consumer {
	return &Consumer{RDB: e.rdb, Stream: e.stream, Group: pipeline.EvaluatorsGroup, Name: name, Dead: e.dead}
}

func (e *testEnv) service(st Stream) *Service {
	return e.serviceWith(st, e.pool)
}

func (e *testEnv) serviceWith(st Stream, pool *pgxpool.Pool) *Service {
	var w io.Writer = io.Discard
	if os.Getenv("KA_TEST_LOG") != "" {
		w = os.Stderr
	}
	log := slog.New(slog.NewTextHandler(w, nil))
	return NewService(Config{Block: 100 * time.Millisecond, Events: e.events}, &Store{Pool: pool}, st, e.rdb, log)
}

// newMonitor creates a user with one HTTP monitor (regions fra, iad, sin) and removes everything
// written for it when the test ends.
func (e *testEnv) newMonitor(t *testing.T, failureThreshold int) (monitor, user string) {
	t.Helper()
	ctx := context.Background()
	if err := e.owner.QueryRow(ctx, `INSERT INTO users (email, password_hash) VALUES ('ev-' || gen_random_uuid() || '@test.io', 'h') RETURNING id`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	if err := e.owner.QueryRow(ctx, `INSERT INTO monitors (user_id, type, name, target, failure_threshold)
		VALUES ($1, 'HTTP', 'site', 'https://example.com', $2) RETURNING id`, user, failureThreshold).Scan(&monitor); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx := context.Background()
		_, _ = e.owner.Exec(ctx, `DELETE FROM users WHERE id = $1`, user)
		_, _ = e.owner.Exec(ctx, `DELETE FROM check_results WHERE monitor_id = $1`, monitor)
		_, _ = e.owner.Exec(ctx, `DELETE FROM rounds WHERE monitor_id = $1`, monitor)
	})
	return monitor, user
}

var testBase = time.Now().Add(-10 * time.Minute).Truncate(time.Second).UnixMilli()

// sched returns the scheduled time of round n.
func sched(n int) int64 { return testBase + int64(n)*60_000 }

func streamVote(mon string, at int64, region string, ok bool) *kapb.ResultEntry {
	r := &kapb.CheckResult{MonitorId: mon, Region: region, ScheduledAtMs: at, Ok: ok, ProbeId: "aws:" + region,
		StartedAtMs: at + 100, StatusCode: 200, Timings: &kapb.Timings{TotalMs: ptr(int32(150))}}
	if !ok {
		r.StatusCode, r.ErrorClass = 0, "TCP_TIMEOUT"
	}
	return &kapb.ResultEntry{Result: r, ExpectedRegions: []string{"fra", "iad", "sin"}, Quorum: 2,
		DeadlineMs: at + 40_000, Source: kapb.ResultEntry_SOURCE_PROBE, ProbeHealth: kapb.ProbeHealth_PROBE_HEALTH_HEALTHY,
		DispatchedAtMs: at, ReceivedAtMs: at + 1000}
}

func ptr[T any](v T) *T { return &v }

func roundEntries(mon string, at int64, ok bool) []*kapb.ResultEntry {
	return []*kapb.ResultEntry{streamVote(mon, at, "fra", ok), streamVote(mon, at, "iad", ok), streamVote(mon, at, "sin", ok)}
}

func watermark(ms int64) *kapb.ResultEntry {
	return &kapb.ResultEntry{Source: kapb.ResultEntry_SOURCE_WATERMARK, WatermarkMs: ms}
}

func (e *testEnv) add(t *testing.T, entries ...*kapb.ResultEntry) []string {
	t.Helper()
	var ids []string
	for _, en := range entries {
		fields, err := pipeline.Encode(en, pipeline.NewTraceparent())
		if err != nil {
			t.Fatal(err)
		}
		id, err := e.rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: e.stream, Values: fields}).Result()
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	return ids
}

// lead runs s.Lead until the returned stop is called (or the test ends).
func lead(t *testing.T, s *Service) (stop func(), done <-chan struct{}) {
	ctx, cancel := context.WithCancel(context.Background())
	ch := make(chan struct{})
	go func() { s.Lead(ctx); close(ch) }()
	var once sync.Once
	stop = func() { once.Do(func() { cancel(); <-ch }) }
	t.Cleanup(stop)
	return stop, ch
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func (e *testEnv) count(t *testing.T, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := e.owner.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
	return n
}

func (e *testEnv) closedRound(t *testing.T, mon string, at int64) (verdict, reason string, reporting int, ok bool) {
	t.Helper()
	var v, r *string
	var rep *int16
	err := e.owner.QueryRow(context.Background(), `SELECT verdict::text, close_reason::text, reporting FROM rounds
		WHERE monitor_id = $1 AND scheduled_at = $2`, mon, time.UnixMilli(at)).Scan(&v, &r, &rep)
	if errors.Is(err, pgx.ErrNoRows) || v == nil {
		return "", "", 0, false
	}
	if err != nil {
		t.Fatal(err)
	}
	return *v, *r, int(*rep), true
}

func (e *testEnv) waitClosed(t *testing.T, mon string, at int64) (verdict, reason string, reporting int) {
	t.Helper()
	waitFor(t, fmt.Sprintf("round %d closed", at), func() bool {
		var ok bool
		verdict, reason, reporting, ok = e.closedRound(t, mon, at)
		return ok
	})
	return verdict, reason, reporting
}

func (e *testEnv) pending(t *testing.T) int64 {
	t.Helper()
	p, err := e.rdb.XPending(context.Background(), e.stream, pipeline.EvaluatorsGroup).Result()
	if err != nil {
		t.Fatal(err)
	}
	return p.Count
}

func (e *testEnv) waitAcked(t *testing.T) {
	t.Helper()
	waitFor(t, "every entry acknowledged", func() bool {
		g, err := e.rdb.XInfoGroups(context.Background(), e.stream).Result()
		if err != nil || len(g) == 0 {
			return false
		}
		last, _ := e.rdb.XRevRangeN(context.Background(), e.stream, "+", "-", 1).Result()
		return e.pending(t) == 0 && (len(last) == 0 || compareIDs(g[0].LastDeliveredID, last[0].ID) >= 0)
	})
}

func TestStrayDeliveryIsProcessedBeforeLaterEntries(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	at := sched(1)
	rs := roundEntries(mon, at, true)
	e.add(t, rs[0], rs[1])
	old := e.consumer("old")
	f := &strayStream{Consumer: e.consumer("new"), hook: func() {
		// A stepped-down leader's last blocking read takes the round's last vote...
		e.add(t, rs[2])
		if _, err := old.Read(context.Background(), 1, 10*time.Millisecond); err != nil {
			t.Error(err)
		}
		// ...and the scheduler then appends a watermark past the round's deadline.
		e.add(t, watermark(at+60_000))
	}}
	lead(t, e.service(f))
	verdict, reason, reporting := e.waitClosed(t, mon, at)
	if verdict != "UP" || reason != ReasonAllReported || reporting != 3 {
		t.Fatalf("round = %s/%s with %d votes; want UP/ALL_REPORTED with 3", verdict, reason, reporting)
	}
}

// strayStream runs hook once, after the first two votes were processed, before a Read.
type strayStream struct {
	*Consumer
	reads int
	hook  func()
}

func (s *strayStream) Read(ctx context.Context, n int64, block time.Duration) ([]redis.XMessage, error) {
	s.reads++
	if s.reads == 2 {
		s.hook()
	}
	return s.Consumer.Read(ctx, n, block)
}

func TestRebuildFinishesOpenRounds(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	at := sched(1)
	ctx := context.Background()
	if _, err := e.owner.Exec(ctx, `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at)
		VALUES ($1::timestamptz, $2, '{fra,iad,sin}', 2, $1, $1::timestamptz + INTERVAL '40 seconds')`, time.UnixMilli(at), mon); err != nil {
		t.Fatal(err)
	}
	if _, err := e.owner.Exec(ctx, `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
		VALUES ($1, $2, 'fra', 'PROBE', 'aws:fra', $1, $1, true, NULL),
		       ($1, $2, 'iad', 'PROBE_UNAVAILABLE', 'aws:iad', $1, $1, false, 'PROBE_UNAVAILABLE')`, time.UnixMilli(at), mon); err != nil {
		t.Fatal(err)
	}
	e.add(t, streamVote(mon, at, "sin", true))
	lead(t, e.service(e.consumer("new")))
	verdict, reason, reporting := e.waitClosed(t, mon, at)
	if verdict != "UP" || reason != ReasonAllReported || reporting != 2 {
		t.Fatalf("round = %s/%s with %d votes; want UP/ALL_REPORTED with 2", verdict, reason, reporting)
	}
}

func TestDuplicateOfAClosedRoundIsIgnored(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	lead(t, e.service(e.consumer("new")))
	e.add(t, roundEntries(mon, sched(1), true)...)
	e.waitClosed(t, mon, sched(1))
	e.waitAcked(t)
	e.add(t, streamVote(mon, sched(1), "iad", true)) // re-delivered vote
	e.add(t, roundEntries(mon, sched(2), true)...)   // no watermark: a phantom round would hold this forever
	e.waitClosed(t, mon, sched(2))
	waitFor(t, "round 2 applied", func() bool {
		return e.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND last_round_at = $2`, mon, time.UnixMilli(sched(2))) == 1
	})
	if n := e.count(t, `SELECT count(*) FROM rounds WHERE monitor_id = $1 AND closed_at IS NULL`, mon); n != 0 {
		t.Fatalf("%d open rounds", n)
	}
}

func TestResultsForADeletedMonitorStillCommit(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	e.add(t, roundEntries(mon, sched(1), false)...)
	if _, err := e.owner.Exec(context.Background(), `DELETE FROM monitors WHERE id = $1`, mon); err != nil {
		t.Fatal(err)
	}
	lead(t, e.service(e.consumer("new")))
	e.waitClosed(t, mon, sched(1))
	e.add(t, roundEntries(mon, sched(2), false)...)
	e.waitClosed(t, mon, sched(2))
	if n := e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, mon); n != 6 {
		t.Fatalf("%d results, want 6", n)
	}
	if n := e.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1`, mon); n != 0 {
		t.Fatal("monitor_state written for a deleted monitor")
	}
	e.waitAcked(t)
}

func TestOpensAndResolvesIncidents(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	lead(t, e.service(e.consumer("new")))
	events := func(kind string) int {
		return e.count(t, `SELECT count(*) FROM incident_events ev JOIN incidents i ON i.id = ev.incident_id
			WHERE i.monitor_id = $1 AND ev.kind = $2::incident_event_kind`, mon, kind)
	}
	e.add(t, roundEntries(mon, sched(1), false)...)
	e.add(t, roundEntries(mon, sched(2), false)...)
	e.waitClosed(t, mon, sched(2))
	waitFor(t, "incident opened", func() bool {
		return e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = 'OPEN'`, mon) == 1
	})
	if events("OPENED") != 1 {
		t.Fatal("no OPENED event")
	}
	e.add(t, roundEntries(mon, sched(3), true)...)
	e.add(t, roundEntries(mon, sched(4), true)...)
	waitFor(t, "incident resolved", func() bool {
		return e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = 'RESOLVED'`, mon) == 1
	})
	if events("RESOLVED") != 1 || events("OPENED") != 1 {
		t.Fatal("want one OPENED and one RESOLVED event")
	}
}

func TestConfigChangesReachTheStateMachine(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	s := e.service(e.consumer("new"))
	lead(t, s)
	ctx := context.Background()
	waitFor(t, "subscribed", func() bool {
		n, _ := e.rdb.PubSubNumSub(ctx, e.events).Result()
		return n[e.events] > 0
	})
	if _, err := e.owner.Exec(ctx, `UPDATE monitors SET failure_threshold = 1 WHERE id = $1`, mon); err != nil {
		t.Fatal(err)
	}
	b, _ := kapb.MarshalJSON(&kapb.MonitorEvent{MonitorId: mon, Op: kapb.MonitorEvent_OP_UPDATED})
	if err := e.rdb.Publish(ctx, e.events, b).Err(); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "config reloaded", func() bool {
		c, ok := s.monitorConfig(mon)
		return ok && c.FailureThreshold == 1
	})
	e.add(t, roundEntries(mon, sched(1), false)...)
	waitFor(t, "incident opened", func() bool {
		return e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = 'OPEN'`, mon) == 1
	})
}

func TestPublishesALiveUpdateAfterCommit(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	ctx := context.Background()
	sub := e.rdb.Subscribe(ctx, pipeline.LiveChannel(mon))
	defer sub.Close()
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	r2, r1 := roundEntries(mon, sched(2), true), roundEntries(mon, sched(1), true)
	e.add(t, append(r2, r1...)...) // later round first: results must still come oldest first
	lead(t, e.service(e.consumer("new")))
	var lu kapb.LiveUpdate
	select {
	case m := <-sub.Channel():
		if err := kapb.UnmarshalJSON([]byte(m.Payload), &lu); err != nil {
			t.Fatal(err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("no live update")
	}
	if lu.GetVerdict() != kapb.Verdict_VERDICT_UP || lu.GetVerdictSinceMs() != sched(1) || len(lu.GetRegions()) != 3 {
		t.Fatalf("live update = %v", &lu)
	}
	if len(lu.GetResults()) != 6 || lu.GetResults()[0].GetResult().GetScheduledAtMs() != sched(1) ||
		lu.GetResults()[5].GetResult().GetScheduledAtMs() != sched(2) {
		t.Fatalf("results not oldest first: %v", lu.GetResults())
	}
}

// countingStream counts Reads and can fail the first Ack and then deliver that batch again.
type countingStream struct {
	*Consumer
	mu        sync.Mutex
	reads     int
	failAck   bool
	acks      int
	redeliver []string
	again     []redis.XMessage
}

func (c *countingStream) Read(ctx context.Context, n int64, block time.Duration) ([]redis.XMessage, error) {
	c.mu.Lock()
	c.reads++
	again := c.again
	c.again, c.redeliver = nil, nil
	c.mu.Unlock()
	if len(again) > 0 {
		return again, nil
	}
	return c.Consumer.Read(ctx, n, block)
}

func (c *countingStream) Ack(ctx context.Context, ids []string) error {
	c.mu.Lock()
	if c.failAck {
		c.failAck = false
		c.redeliver = ids
		c.mu.Unlock()
		// keep the entries: the retried Ack succeeds and trims them, but they are delivered again
		for _, id := range ids {
			ms, err := c.RDB.XRangeN(ctx, c.Stream, id, id, 1).Result()
			if err != nil {
				return err
			}
			c.mu.Lock()
			c.again = append(c.again, ms...)
			c.mu.Unlock()
		}
		return errors.New("ack: connection reset")
	}
	c.acks++
	c.mu.Unlock()
	return c.Consumer.Ack(ctx, ids)
}

func (c *countingStream) Reads() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.reads
}

func TestAckFailureAfterCommitIsHarmless(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 1)
	f := &countingStream{Consumer: e.consumer("new"), failAck: true}
	e.add(t, roundEntries(mon, sched(1), false)...)
	lead(t, e.service(f))
	waitFor(t, "the batch acknowledged after being delivered again", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return f.acks >= 2 && f.redeliver == nil
	})
	e.waitAcked(t)
	if n := e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, mon); n != 3 {
		t.Fatalf("%d results", n)
	}
	if n := e.count(t, `SELECT count(*) FROM rounds WHERE monitor_id = $1`, mon); n != 1 {
		t.Fatalf("%d rounds", n)
	}
	if n := e.count(t, `SELECT count(*) FROM incident_events ev JOIN incidents i ON i.id = ev.incident_id WHERE i.monitor_id = $1`, mon); n != 1 {
		t.Fatalf("%d incident events, want 1", n)
	}
}

// poolVia opens a pool as ka_evaluator_svc whose connections go through addr.
func poolVia(t *testing.T, addr string) *pgxpool.Pool {
	t.Helper()
	cfg, err := pgxpool.ParseConfig(dbtest.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	host, port, _ := splitHostPort(addr)
	cfg.ConnConfig.Host, cfg.ConnConfig.Port = host, port
	cfg.ConnConfig.Fallbacks = nil // else a refused connection falls back to the real address
	cfg.ConnConfig.ConnectTimeout = 2 * time.Second
	cfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error {
		_, err := c.Exec(ctx, `SET ROLE ka_evaluator_svc`)
		return err
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func splitHostPort(addr string) (string, uint16, error) {
	u, err := url.Parse("tcp://" + addr)
	if err != nil {
		return "", 0, err
	}
	var p uint16
	_, err = fmt.Sscan(u.Port(), &p)
	return u.Hostname(), p, err
}

func TestDatabaseOutageRetriesInPlace(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	cfg, err := pgx.ParseConfig(dbtest.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	proxy := dbtest.NewProxy(t, fmt.Sprintf("%s:%d", cfg.Host, cfg.Port))
	f := &countingStream{Consumer: e.consumer("new")}
	lead(t, e.serviceWith(f, poolVia(t, proxy.Addr())))
	waitFor(t, "reading", func() bool { return f.Reads() > 0 })
	proxy.Cut()
	e.add(t, roundEntries(mon, sched(1), true)...)
	waitFor(t, "entries read", func() bool { return e.pending(t) > 0 })
	readsDuringOutage, held := f.Reads(), e.pending(t)
	time.Sleep(1500 * time.Millisecond)
	if f.Reads() != readsDuringOutage {
		t.Fatal("read further while the batch was failing")
	}
	if e.pending(t) != held {
		t.Fatal("entries acknowledged or read during the outage")
	}
	proxy.Restore()
	e.waitClosed(t, mon, sched(1))
	e.waitAcked(t)
	if n := e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, mon); n != 3 {
		t.Fatalf("%d results", n)
	}
}

func TestRedisOutagePausesAndResumes(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	opts, err := redis.ParseURL(dbtest.RedisURL(t))
	if err != nil {
		t.Fatal(err)
	}
	proxy := dbtest.NewProxy(t, opts.Addr)
	opts.Addr = proxy.Addr()
	opts.DialTimeout = time.Second
	viaProxy := redis.NewClient(opts)
	t.Cleanup(func() { _ = viaProxy.Close() })
	c := e.consumer("new")
	c.RDB = viaProxy
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	s := NewService(Config{Block: 100 * time.Millisecond, Events: e.events}, &Store{Pool: e.pool}, c, viaProxy, log)
	_, done := lead(t, s)
	e.add(t, roundEntries(mon, sched(1), true)...)
	e.waitClosed(t, mon, sched(1))
	proxy.Cut()
	e.add(t, roundEntries(mon, sched(2), true)...)
	time.Sleep(3 * time.Second)
	select {
	case <-done:
		t.Fatal("Lead returned during the Redis outage")
	default:
	}
	proxy.Restore()
	e.waitClosed(t, mon, sched(2))
	e.waitAcked(t)
	if n := e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, mon); n != 6 {
		t.Fatalf("%d results", n)
	}
}

// A read that Redis delivers but whose reply is lost (the connection drops in between) leaves the
// entries pending for this consumer, where ">" never returns them. After the outage the evaluator
// must finish them itself, not wait for the next takeover.
func TestEntriesDeliveredDuringAnOutageAreNotStranded(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	outage := e.leadViaProxy(t, "new")
	e.add(t, roundEntries(mon, sched(1), true)...)
	e.waitClosed(t, mon, sched(1))

	outage(func() {
		e.add(t, roundEntries(mon, sched(2), true)...)
		e.deliverTo(t, "new") // the lost reply: Redis delivered round 2, the evaluator never saw it
	})

	e.waitClosed(t, mon, sched(2))
	e.waitAcked(t)
}

// After a failed read, entries a stepped-down leader still holds are older than the ones whose
// reply was lost, so they must be finished first (D2). Otherwise the lost batch's watermark
// passes their deadline and their round closes without their votes.
func TestEntriesHeldByTheOldLeaderComeFirstAfterALostReply(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	outage := e.leadViaProxy(t, "new")
	e.add(t, roundEntries(mon, sched(1), true)...)
	e.waitClosed(t, mon, sched(1))
	e.add(t, streamVote(mon, sched(2), "fra", true)) // round 2 opens with one vote
	e.waitAcked(t)

	outage(func() {
		// The previous leader read round 2's other votes and has not acked them yet.
		e.add(t, streamVote(mon, sched(2), "iad", true), streamVote(mon, sched(2), "sin", true))
		e.deliverTo(t, "old")
		e.add(t, roundEntries(mon, sched(3), true)...)
		e.add(t, watermark(sched(3)+60_000)) // past round 2's deadline
		e.deliverTo(t, "new")                // the lost reply: round 3 and the watermark
	})

	e.waitClosed(t, mon, sched(3))
	_, reason, reporting := e.waitClosed(t, mon, sched(2))
	if reporting != 3 {
		t.Fatalf("round 2 closed (%s) with %d of 3 votes: the old leader's entries came too late", reason, reporting)
	}
	e.waitAcked(t)
}

// signalStream says when a read starts, and makes that read wait long enough to be cut.
type signalStream struct {
	*Consumer
	reading chan struct{}
}

func (s *signalStream) Read(ctx context.Context, count int64, block time.Duration) ([]redis.XMessage, error) {
	select {
	case s.reading <- struct{}{}:
		block = 5 * time.Second
	default:
	}
	return s.Consumer.Read(ctx, count, block)
}

// leadViaProxy starts a leader named name whose Redis connection goes through a proxy. The function
// it returns cuts the connection in the middle of a read, the only time a reply can be lost, and
// restores it after during.
func (e *testEnv) leadViaProxy(t *testing.T, name string) (outage func(during func())) {
	t.Helper()
	opts, err := redis.ParseURL(dbtest.RedisURL(t))
	if err != nil {
		t.Fatal(err)
	}
	proxy := dbtest.NewProxy(t, opts.Addr)
	opts.Addr = proxy.Addr()
	opts.DialTimeout = time.Second
	viaProxy := StreamClient(opts)
	t.Cleanup(func() { _ = viaProxy.Close() })
	c := e.consumer(name)
	c.RDB = viaProxy
	st := &signalStream{Consumer: c, reading: make(chan struct{})}
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	lead(t, NewService(Config{Block: 100 * time.Millisecond, Events: e.events}, &Store{Pool: e.pool}, st, viaProxy, log))
	return func(during func()) {
		<-st.reading
		time.Sleep(100 * time.Millisecond) // the read now waits in Redis
		proxy.Cut()
		during()
		proxy.Restore()
	}
}

// deliverTo reads every new entry as consumer, leaving them pending for it.
func (e *testEnv) deliverTo(t *testing.T, consumer string) {
	t.Helper()
	if _, err := e.rdb.XReadGroup(context.Background(), &redis.XReadGroupArgs{
		Group: pipeline.EvaluatorsGroup, Consumer: consumer, Streams: []string{e.stream, ">"}, Count: 100, Block: -1,
	}).Result(); err != nil {
		t.Fatal(err)
	}
}

// A vote whose entry names a different region set than the round's first entry (a
// D8 re-send after the monitor's regions changed) is stored, and after a rebuild it is counted,
// so closing the round violates rounds_counts on every attempt.
func TestForeignRegionVoteDoesNotPoisonARebuild(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	other, _ := e.newMonitor(t, 2)
	early, at := sched(0), sched(1)

	// Round "early" is still open (only fra voted), so round "at" is held behind it.
	e.add(t, streamVote(mon, early, "fra", true))
	// Round "at": the old leader's fra/iad/sin votes plus the new leader's re-send for syd.
	syd := streamVote(mon, at, "syd", true)
	syd.ExpectedRegions = []string{"fra", "iad", "syd"}
	e.add(t, append(roundEntries(mon, at, true), syd)...)
	stop, _ := lead(t, e.service(e.consumer("a")))
	e.waitAcked(t)
	stop() // evaluator failover

	lead(t, e.service(e.consumer("b"))) // rebuild: round "at" comes back with 4 votes for 3 regions
	// The next watermarks would close "early" (deadline passed) and then "at".
	e.add(t, watermark(time.Now().UnixMilli()))
	// An unrelated monitor's round that only a watermark can close.
	e.add(t, streamVote(other, at, "fra", false), streamVote(other, at, "iad", false))
	e.add(t, watermark(time.Now().UnixMilli()+1))
	time.Sleep(8 * time.Second)

	dead, _ := e.rdb.XLen(context.Background(), e.dead).Result()
	_, _, _, earlyClosed := e.closedRound(t, mon, early)
	_, _, _, otherClosed := e.closedRound(t, other, at)
	t.Logf("dead-lettered=%d earlyClosed=%v otherMonitorClosed=%v", dead, earlyClosed, otherClosed)
	if dead > 0 || !earlyClosed || !otherClosed {
		t.Fatalf("pipeline poisoned: %d entries dead-lettered, early round closed=%v, other monitor's round closed=%v", dead, earlyClosed, otherClosed)
	}
}

type lockedBuffer struct {
	mu sync.Mutex
	b  []byte
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.b = append(l.b, p...)
	return len(p), nil
}

// lines returns the JSON log lines with this message.
func (l *lockedBuffer) lines(t *testing.T, msg string) []map[string]any {
	t.Helper()
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []map[string]any
	for _, raw := range strings.Split(strings.TrimSpace(string(l.b)), "\n") {
		if raw == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(raw), &m); err != nil {
			t.Fatal(err)
		}
		if m["msg"] == msg {
			out = append(out, m)
		}
	}
	return out
}

func TestVerdictChangeIsLoggedWithTraceID(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 1)
	cfg, err := pgx.ParseConfig(dbtest.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	proxy := dbtest.NewProxy(t, fmt.Sprintf("%s:%d", cfg.Host, cfg.Port))
	var buf lockedBuffer
	s := NewService(Config{Block: 100 * time.Millisecond, Events: e.events}, &Store{Pool: poolVia(t, proxy.Addr())},
		e.consumer("new"), e.rdb, slog.New(slog.NewJSONHandler(&buf, nil)))
	lead(t, s)
	e.add(t, roundEntries(mon, sched(1), true)...)
	e.waitClosed(t, mon, sched(1))
	e.waitAcked(t)

	proxy.Cut()
	var lastTP string
	for _, en := range roundEntries(mon, sched(2), false) {
		lastTP = pipeline.NewTraceparent()
		fields, err := pipeline.Encode(en, lastTP)
		if err != nil {
			t.Fatal(err)
		}
		if err := e.rdb.XAdd(context.Background(), &redis.XAddArgs{Stream: e.stream, Values: fields}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, "entries read", func() bool { return e.pending(t) > 0 })
	time.Sleep(time.Second) // failed attempts meanwhile
	downLines := func() []map[string]any {
		var out []map[string]any
		for _, l := range buf.lines(t, "verdict changed") {
			if l["to"] == "DOWN" {
				out = append(out, l)
			}
		}
		return out
	}
	if n := len(downLines()); n != 0 {
		t.Fatalf("%d verdict changed lines before the commit", n)
	}
	proxy.Restore()
	e.waitClosed(t, mon, sched(2))
	waitFor(t, "verdict changed line", func() bool { return len(downLines()) > 0 })
	ls := downLines()
	if len(ls) != 1 {
		t.Fatalf("%d verdict changed lines", len(ls))
	}
	l := ls[0]
	if l["monitor_id"] != mon || l["from"] != "UP" || l["trace_id"] != pipeline.TraceID(lastTP) {
		t.Fatalf("verdict changed line %v (want trace_id %s)", l, pipeline.TraceID(lastTP))
	}
}
