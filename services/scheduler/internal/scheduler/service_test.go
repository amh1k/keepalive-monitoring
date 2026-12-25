package scheduler

import (
	"context"
	"crypto/rand"
	"fmt"
	mrand "math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/leader"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

const schedulerRole = "ka_scheduler"

var testRegions = []string{"fra", "iad", "sin"}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// idWithSlot returns a monitor id whose first slot after from, at this interval, lies in [lo, hi).
func idWithSlot(from time.Time, intervalS int32, lo, hi time.Duration) string {
	iv := time.Duration(intervalS) * time.Second
	for {
		id := newUUID()
		next := SlotAtOrBefore(from, iv, Jitter(id, iv)).Add(iv)
		if d := next.Sub(from); d >= lo && d < hi {
			return id
		}
	}
}

// idWithPastSlot returns a monitor id whose latest slot at or before from is ago..ago+1s old.
func idWithPastSlot(from time.Time, intervalS int32, ago time.Duration) string {
	iv := time.Duration(intervalS) * time.Second
	for {
		id := newUUID()
		d := from.Sub(SlotAtOrBefore(from, iv, Jitter(id, iv)))
		if d >= ago && d < ago+time.Second {
			return id
		}
	}
}

type fixture struct {
	t      *testing.T
	owner  *pgxpool.Pool
	pool   *pgxpool.Pool
	rdb    *redis.Client
	userID string
	stream string
	events string
	probes map[string]Probe
	fakes  map[string]*fakeProbe
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{
		t:      t,
		owner:  dbtest.Pool(t),
		pool:   dbtest.PoolAs(t, schedulerRole),
		rdb:    dbtest.Redis(t),
		stream: dbtest.Key(t, "results"),
		events: dbtest.Key(t, "events"),
		probes: map[string]Probe{},
		fakes:  map[string]*fakeProbe{},
	}
	ctx := context.Background()
	if err := f.owner.QueryRow(ctx,
		`INSERT INTO users (email, password_hash) VALUES ('sched-' || gen_random_uuid() || '@test.io', 'h') RETURNING id::text`,
	).Scan(&f.userID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = f.owner.Exec(context.Background(), `DELETE FROM users WHERE id = $1`, f.userID) })
	for _, region := range testRegions {
		fp := &fakeProbe{region: region}
		f.fakes[region] = fp
		srv := httptest.NewServer(fp)
		t.Cleanup(srv.Close)
		f.probes[region] = Probe{Region: region, URL: srv.URL, Secret: testSecret}
	}
	return f
}

// insertMonitor inserts an HTTP monitor on a host of this test's own. The leader loads every monitor in
// the database, also those of other packages' tests running at the same time, and with a 1 s tick the
// per-host cap (D31) lets one request per second through: on a shared host theirs can take it.
func (f *fixture) insertMonitor(id string, intervalS int32) {
	f.t.Helper()
	if _, err := f.owner.Exec(context.Background(),
		`INSERT INTO monitors (id, user_id, type, name, target, interval_s, timeout_ms) VALUES ($1, $2, 'HTTP', 'svc', $4, $3, 2000)`,
		id, f.userID, intervalS, "https://"+f.userID+".example.com"); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.owner.Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) config() Config {
	return Config{Tick: time.Second, Probes: f.probes, Stream: f.stream, Events: f.events}
}

func (f *fixture) service(cfg Config, pool *pgxpool.Pool) *Service {
	return NewService(cfg, &Store{Pool: pool}, f.rdb, &http.Client{}, nil)
}

// lead runs Lead until the returned stop is called (or the test ends).
func (f *fixture) lead(cfg Config) (stop func()) {
	s := f.service(cfg, f.pool)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Lead(ctx); close(done) }()
	stop = func() { cancel(); <-done }
	f.t.Cleanup(stop)
	eventually(f.t, 5*time.Second, "the event subscription", func() bool {
		n, _ := f.rdb.PubSubNumSub(context.Background(), f.events).Result()
		return n[f.events] > 0
	})
	return stop
}

func (f *fixture) publish(id string, op kapb.MonitorEvent_Op) {
	f.t.Helper()
	b, _ := kapb.MarshalJSON(&kapb.MonitorEvent{MonitorId: id, Op: op})
	if err := f.rdb.Publish(context.Background(), f.events, b).Err(); err != nil {
		f.t.Fatal(err)
	}
}

// entries returns the PROBE entries for these monitors, in stream order.
func (f *fixture) entries(ids ...string) []*kapb.ResultEntry {
	f.t.Helper()
	want := map[string]bool{}
	for _, id := range ids {
		want[id] = true
	}
	var out []*kapb.ResultEntry
	for _, s := range readStream(f.t, f.rdb, f.stream) {
		if s.e.GetSource() == kapb.ResultEntry_SOURCE_PROBE && want[s.e.GetResult().GetMonitorId()] {
			out = append(out, s.e)
		}
	}
	return out
}

func onGrid(t *testing.T, e *kapb.ResultEntry, intervalS int32) {
	t.Helper()
	iv := time.Duration(intervalS) * time.Second
	at := time.UnixMilli(e.GetResult().GetScheduledAtMs())
	if !SlotAtOrBefore(at, iv, Jitter(e.GetResult().GetMonitorId(), iv)).Equal(at) {
		t.Fatalf("scheduled_at %v is not on the %s grid", at, iv)
	}
}

func TestLeaderDispatchesLoadedMonitors(t *testing.T) {
	f := newFixture(t)
	id := idWithSlot(time.Now(), 30, 2*time.Second, 3*time.Second)
	f.insertMonitor(id, 30)
	f.lead(f.config())
	var es []*kapb.ResultEntry
	eventually(t, 6*time.Second, "entries for 3 regions", func() bool { es = f.entries(id); return len(es) >= 3 })
	regions := map[string]bool{}
	for _, e := range es[:3] {
		regions[e.GetResult().GetRegion()] = true
		onGrid(t, e, 30)
		if e.GetQuorum() != 2 || len(e.GetExpectedRegions()) != 3 {
			t.Fatalf("metadata %v", e)
		}
	}
	if len(regions) != 3 {
		t.Fatalf("regions %v", regions)
	}
}

func TestFastLaneOnCreate(t *testing.T) {
	f := newFixture(t)
	cfg := f.config()
	cfg.Tick = 10 * time.Second
	f.lead(cfg)
	id := idWithSlot(time.Now(), 30, 20*time.Second, 30*time.Second)
	f.insertMonitor(id, 30)
	sent := time.Now()
	f.publish(id, kapb.MonitorEvent_OP_CREATED)
	var es []*kapb.ResultEntry
	eventually(t, time.Second, "a fast-lane round", func() bool { es = f.entries(id); return len(es) >= 3 })
	for _, e := range es {
		d := e.GetDispatchedAtMs()
		if d < sent.UnixMilli() || e.GetResult().GetScheduledAtMs() != d {
			t.Fatalf("not a fast-lane round: %v", e)
		}
		if e.GetDeadlineMs() != FastLaneDeadline(time.UnixMilli(d), 2*time.Second).UnixMilli() {
			t.Fatalf("deadline %d, dispatched %d", e.GetDeadlineMs(), d)
		}
	}
}

func TestEventsUpdateTheSchedule(t *testing.T) {
	f := newFixture(t)
	now := time.Now()
	iv31 := 31 * time.Second
	var id string
	for {
		id = idWithSlot(now, 30, 2*time.Second, 3*time.Second)
		next31 := SlotAtOrBefore(now, iv31, Jitter(id, iv31)).Add(iv31)
		if d := next31.Sub(now); d >= 7*time.Second && d < 9*time.Second {
			break
		}
	}
	f.insertMonitor(id, 30)
	f.lead(f.config())
	f.exec(`UPDATE monitors SET paused_at = now() WHERE id = $1`, id)
	f.publish(id, kapb.MonitorEvent_OP_PAUSED)
	time.Sleep(4 * time.Second) // past the 30 s slot
	if n := len(f.entries(id)); n != 0 {
		t.Fatalf("%d entries for a paused monitor", n)
	}
	f.exec(`UPDATE monitors SET paused_at = NULL, interval_s = 31 WHERE id = $1`, id)
	f.publish(id, kapb.MonitorEvent_OP_UPDATED)
	var es []*kapb.ResultEntry
	eventually(t, 8*time.Second, "rounds again", func() bool { es = f.entries(id); return len(es) >= 3 })
	onGrid(t, es[0], 31)
}

func TestResyncRepairsAMissedEvent(t *testing.T) {
	f := newFixture(t)
	now := time.Now()
	iv31 := 31 * time.Second
	var id string
	for {
		id = idWithSlot(now, 30, 12*time.Second, 22*time.Second) // the last 30 s slot is outside the catch-up window
		next31 := SlotAtOrBefore(now, iv31, Jitter(id, iv31)).Add(iv31)
		if d := next31.Sub(now); d >= 4*time.Second && d < 7*time.Second {
			break
		}
	}
	f.insertMonitor(id, 30)
	cfg := f.config()
	cfg.Resync = 2 * time.Second
	f.lead(cfg)
	f.exec(`UPDATE monitors SET interval_s = 31 WHERE id = $1`, id)
	var es []*kapb.ResultEntry
	eventually(t, 9*time.Second, "rounds on the new grid", func() bool { es = f.entries(id); return len(es) >= 1 })
	onGrid(t, es[0], 31)
}

func TestTakeoverResendsRecentSlots(t *testing.T) {
	f := newFixture(t)
	start := time.Now().Add(300 * time.Millisecond)
	id := idWithPastSlot(start, 30, 3*time.Second)
	f.insertMonitor(id, 30)
	time.Sleep(time.Until(start))
	f.lead(f.config())
	var es []*kapb.ResultEntry
	eventually(t, 3*time.Second, "the recent slot", func() bool { es = f.entries(id); return len(es) >= 3 })
	if at := time.UnixMilli(es[0].GetResult().GetScheduledAtMs()); !at.Before(start) {
		t.Fatalf("scheduled_at %v is not the slot before the takeover at %v", at, start)
	}
}

// With the production 20 s tick, a slot 18 s before the takeover must go out at once. Waiting for
// the first tick would let the monitor's next slot fall due too, and PopDue sends only the latest.
func TestTakeoverSendsCatchUpSlotsImmediately(t *testing.T) {
	f := newFixture(t)
	start := time.Now().Add(300 * time.Millisecond)
	id := idWithPastSlot(start, 30, 18*time.Second)
	f.insertMonitor(id, 30)
	iv := 30 * time.Second
	slot := SlotAtOrBefore(start, iv, Jitter(id, iv))
	time.Sleep(time.Until(start))
	cfg := f.config()
	cfg.Tick = 20 * time.Second
	f.lead(cfg)
	var es []*kapb.ResultEntry
	eventually(t, 3*time.Second, "the catch-up slot", func() bool { es = f.entries(id); return len(es) >= 3 })
	if at := time.UnixMilli(es[0].GetResult().GetScheduledAtMs()); !at.Equal(slot) {
		t.Fatalf("first round scheduled_at %v, want the catch-up slot %v", at, slot)
	}
}

// insertEverySecond inserts 30 monitors with a 30 s interval, one due in each second ahead.
func (f *fixture) insertEverySecond() []string {
	now := time.Now()
	var ids []string
	for k := range 30 {
		id := idWithSlot(now, 30, time.Duration(k)*time.Second, time.Duration(k+1)*time.Second)
		f.insertMonitor(id, 30)
		ids = append(ids, id)
	}
	return ids
}

func TestStopsWhenLeadershipEnds(t *testing.T) {
	f := newFixture(t)
	ids := f.insertEverySecond()
	stop := f.lead(f.config())
	eventually(t, 4*time.Second, "some rounds", func() bool { return len(f.entries(ids...)) > 0 })
	stop()
	n := len(f.entries(ids...))
	time.Sleep(2500 * time.Millisecond)
	if m := len(f.entries(ids...)); m != n {
		t.Fatalf("%d entries after leadership ended", m-n)
	}
}

func TestOnlyLiveProbedMonitorsAreLoaded(t *testing.T) {
	f := newFixture(t)
	live, kw, paused, deleted, tcp, tls, cron := newUUID(), newUUID(), newUUID(), newUUID(), newUUID(), newUUID(), newUUID()
	f.insertMonitor(live, 60)
	f.insertMonitor(paused, 60)
	f.insertMonitor(deleted, 60)
	f.exec(`INSERT INTO monitors (id, user_id, type, name, target, keyword, keyword_mode, max_latency_ms, expect_status, quorum)
	        VALUES ($1, $2, 'KEYWORD', 'kw', 'https://example.com', 'ok', 'NOT_CONTAINS', 800, '[[200, 204], [301, 302]]', 3)`, kw, f.userID)
	f.exec(`INSERT INTO monitors (id, user_id, type, name, target) VALUES ($1, $2, 'TCP', 'tcp', 'example.com:5432')`, tcp, f.userID)
	f.exec(`INSERT INTO monitors (id, user_id, type, name, target) VALUES ($1, $2, 'TLS', 'tls', 'example.com:993')`, tls, f.userID)
	f.exec(`INSERT INTO monitors (id, user_id, type, name, regions) VALUES ($1, $2, 'HEARTBEAT', 'cron', '{}')`, cron, f.userID)
	f.exec(`UPDATE monitors SET paused_at = now() WHERE id = $1`, paused)
	f.exec(`UPDATE monitors SET deleted_at = now() WHERE id = $1`, deleted)

	st := &Store{Pool: f.pool}
	ms, err := st.LoadMonitors(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]Monitor{}
	for _, m := range ms {
		got[m.ID] = m
	}
	for _, id := range []string{paused, deleted, cron} {
		if _, ok := got[id]; ok {
			t.Fatalf("loaded %s", id)
		}
		if _, found, err := st.LoadMonitor(context.Background(), id); err != nil || found {
			t.Fatalf("LoadMonitor(%s) = %v, %v", id, found, err)
		}
	}
	if _, ok := got[live]; !ok {
		t.Fatal("live HTTP monitor not loaded")
	}
	for id, want := range map[string][2]string{tcp: {"TCP", "example.com:5432"}, tls: {"TLS", "example.com:993"}} {
		one, found, err := st.LoadMonitor(context.Background(), id)
		if err != nil || !found {
			t.Fatalf("%s monitor: %v %v", want[0], found, err)
		}
		for _, m := range []Monitor{got[id], one} {
			if m.Type != want[0] || m.Target != want[1] {
				t.Fatalf("%s monitor %+v", want[0], m)
			}
		}
	}
	m, found, err := st.LoadMonitor(context.Background(), kw)
	if err != nil || !found {
		t.Fatalf("keyword monitor: %v %v", found, err)
	}
	if m.Type != "KEYWORD" || *m.KeywordMode != "NOT_CONTAINS" || *m.MaxLatencyMs != 800 || *m.Quorum != 3 ||
		len(m.ExpectStatus) != 2 || m.ExpectStatus[1] != [2]int32{301, 302} || len(m.Regions) != 3 || m.ConfigVersion < 1 {
		t.Fatalf("monitor %+v", m)
	}
}

// proxiedConnString points the test database URL at addr.
func proxiedConnString(t *testing.T, addr string) string {
	u, err := url.Parse(dbtest.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	u.Host = addr
	return u.String()
}

func TestDatabaseOutageStopsAndResumesDispatch(t *testing.T) {
	f := newFixture(t)
	ids := f.insertEverySecond()

	direct, err := url.Parse(dbtest.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	px := dbtest.NewProxy(t, direct.Host)
	conn := proxiedConnString(t, px.Addr())
	pcfg, err := pgxpool.ParseConfig(conn)
	if err != nil {
		t.Fatal(err)
	}
	setRole := "SET ROLE " + pgx.Identifier{schedulerRole}.Sanitize()
	pcfg.AfterConnect = func(ctx context.Context, c *pgx.Conn) error { _, err := c.Exec(ctx, setRole); return err }
	pool, err := pgxpool.NewWithConfig(context.Background(), pcfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	cfg := f.config()
	svc := f.service(cfg, pool)
	// A lock key of its own, so tests running in parallel against the same database don't wait on each other.
	el := leader.New(conn, 7_300_000+mrand.Int64N(1_000_000), leader.Options{CheckInterval: 200 * time.Millisecond, RetryDelay: 200 * time.Millisecond})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { _ = el.Run(ctx, svc.Lead); close(done) }()
	t.Cleanup(func() { cancel(); <-done })

	eventually(t, 5*time.Second, "dispatch", func() bool { return len(f.entries(ids...)) > 0 })
	px.Cut()
	time.Sleep(2 * time.Second)
	if el.IsLeader() {
		t.Fatal("still leading 2 s into the outage")
	}
	n := len(f.entries(ids...))
	time.Sleep(3 * time.Second)
	if m := len(f.entries(ids...)); m != n {
		t.Fatalf("%d entries dispatched during the outage", m-n)
	}
	px.Restore()
	restored := time.Now()
	eventually(t, cfg.Tick+5*time.Second+time.Second, "dispatch to resume", func() bool { return len(f.entries(ids...)) > n })
	t.Logf("resumed %s after the restore", time.Since(restored).Round(time.Millisecond))
}

func TestFastLaneKeepsTheEventsTraceparent(t *testing.T) {
	r := &leaderRun{Service: NewService(Config{}, nil, nil, nil, nil), ctx: context.Background(), schedule: NewSchedule()}
	m := Monitor{ID: newUUID(), Type: "HTTP", Target: "https://example.com", Method: "GET", TimeoutMs: 2000, IntervalS: 60, Regions: testRegions}
	tp := pipeline.NewTraceparent()
	rd, ok := r.fastLaneRound(m, &kapb.MonitorEvent{MonitorId: m.ID, Op: kapb.MonitorEvent_OP_CREATED, Traceparent: tp}, time.Now())
	if !ok || rd.Traceparent != tp {
		t.Fatalf("fast-lane traceparent %q, want %q", rd.Traceparent, tp)
	}
	bad := "00-ABC-01"
	rd, ok = r.fastLaneRound(m, &kapb.MonitorEvent{MonitorId: m.ID, Op: kapb.MonitorEvent_OP_CREATED, Traceparent: bad}, time.Now())
	if !ok || rd.Traceparent == bad || !pipeline.ValidTraceparent(rd.Traceparent) {
		t.Fatalf("invalid traceparent kept or not replaced: %q", rd.Traceparent)
	}
}
