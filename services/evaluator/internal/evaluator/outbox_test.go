package evaluator

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"maps"
	"net"
	"os"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/otel/attribute"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

const fixtureDir = "../../../../proto/testdata/"

func readFixture(t *testing.T, name string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(fixtureDir + name)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(b, &m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestPayloadMatchesSharedFixture(t *testing.T) {
	class := "HTTP_5XX"
	all := []string{"fra", "iad", "sin"}
	first := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	opened := first.Add(20 * time.Second)
	resolved := time.Date(2026, 12, 22, 10, 3, 30, 0, time.UTC)
	down := AlertPayload{
		Event: "DOWN", IncidentID: "3f6c2a1e-8b4d-4c7a-9e21-5d0f6b7a8c90",
		Monitor:    PayloadMonitor{ID: "7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c", Name: "Shop API", Host: hostOf("https://api.shop.example/health")},
		ErrorClass: &class, FailingRegions: all, ExpectedRegions: all,
		Summary: Diagnose(class, all, all), FirstFailureAt: first, OpenedAt: opened,
	}
	rec := down
	rec.Event, rec.ResolvedAt, rec.Summary = "RECOVERED", &resolved, RecoveredSummary(opened, resolved, class)
	for name, p := range map[string]AlertPayload{"alert_payload_down.json": down, "alert_payload_recovered.json": rec} {
		b, err := payloadJSON(p)
		if err != nil {
			t.Fatal(err)
		}
		var got map[string]any
		if err := json.Unmarshal(b, &got); err != nil {
			t.Fatal(err)
		}
		want := readFixture(t, name)
		gb, _ := json.Marshal(got)
		wb, _ := json.Marshal(want)
		if string(gb) != string(wb) {
			t.Errorf("%s:\n got %s\nwant %s", name, gb, wb)
		}
	}
}

func TestHostOf(t *testing.T) {
	cases := map[string]string{
		"https://API.shop.example:8443/x?token=s": "api.shop.example",
		"http://user:pw@example.com/a#b":          "example.com",
		"https://[2001:db8::1]:443/p":             "2001:db8::1",
		"db.example.com:5432":                     "db.example.com",
		"":                                        "",
	}
	for in, want := range cases {
		if got := hostOf(in); got != want {
			t.Errorf("hostOf(%q) = %q, want %q", in, got, want)
		}
	}
}

// --- database tests ---

func (e *testEnv) channel(t *testing.T, user, typ string, enabled, verified bool) string {
	t.Helper()
	var id string
	if err := e.owner.QueryRow(context.Background(), `
		INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id, enabled, verified_at)
		VALUES ($1, $2::channel_type, 'ch', '\x00'::bytea, 1, $3, CASE WHEN $4 THEN now() END) RETURNING id`,
		user, typ, enabled, verified).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (e *testEnv) policy(t *testing.T, mon, ch, user string, events ...string) {
	t.Helper()
	if _, err := e.owner.Exec(context.Background(), `INSERT INTO notification_policies (monitor_id, channel_id, user_id, events)
		VALUES ($1, $2, $3, $4::notify_event[])`, mon, ch, user, events); err != nil {
		t.Fatal(err)
	}
}

// channels is the policy set of TestOpenIncidentQueuesOneRowPerSubscribedChannel.
type channels struct{ ch1, ch2, ch3, ch4, ch5 string }

func (e *testEnv) subscribe(t *testing.T, mon, user string) channels {
	t.Helper()
	c := channels{
		ch1: e.channel(t, user, "DISCORD", true, false),
		ch2: e.channel(t, user, "SLACK", true, false),
		ch3: e.channel(t, user, "WEBHOOK", false, false),
		ch4: e.channel(t, user, "EMAIL", true, false),
		ch5: e.channel(t, user, "EMAIL", true, true),
	}
	e.policy(t, mon, c.ch1, user, "DOWN", "RECOVERED")
	e.policy(t, mon, c.ch2, user, "RECOVERED")
	e.policy(t, mon, c.ch3, user, "DOWN")
	e.policy(t, mon, c.ch4, user, "DOWN")
	e.policy(t, mon, c.ch5, user, "DOWN")
	return c
}

// seq commits one round at a time with the state carried over, as the Service does.
type seq struct {
	store *Store
	cfg   MonitorConfig
	mon   string
	state MonitorState
}

func (e *testEnv) seq(t *testing.T, failure, recovery int) (*seq, string) {
	t.Helper()
	mon, user := e.newMonitor(t, failure)
	if _, err := e.owner.Exec(context.Background(), `UPDATE monitors SET recovery_threshold = $2 WHERE id = $1`, mon, recovery); err != nil {
		t.Fatal(err)
	}
	return &seq{store: &Store{Pool: e.pool}, mon: mon, state: MonitorState{Verdict: Unknown},
		cfg: MonitorConfig{UserID: user, FailureThreshold: failure, RecoveryThreshold: recovery, Name: "site", Target: "https://example.com"}}, user
}

func verdictEntries(mon string, at int64, v Verdict) []*kapb.ResultEntry {
	es := roundEntries(mon, at, v == Up || v == Degraded)
	switch v {
	case Down:
		for _, en := range es {
			en.Result.ErrorClass = "HTTP_5XX"
		}
	case Degraded:
		es[0].Result.Ok, es[0].Result.ErrorClass = false, "HTTP_5XX"
	}
	return es
}

func (q *seq) batch(t *testing.T, n int, v Verdict) *Batch {
	t.Helper()
	a := NewAssembler()
	b := &Batch{}
	for _, pb := range verdictEntries(q.mon, sched(n), v) {
		e, err := FromStream("1-1", pb, pipeline.NewTraceparent())
		if err != nil {
			t.Fatal(err)
		}
		ad := a.Add(e)
		b.Results = append(b.Results, StoredResult{Entry: e, Late: ad.Late})
		if ad.New {
			b.NewRounds = append(b.NewRounds, ad.Round)
		}
	}
	for _, r := range a.TakeReady() {
		from := q.state.Verdict
		st, eff, _ := Apply(q.state, q.cfg, r)
		q.state = st
		b.Applied = append(b.Applied, Applied{Round: r, State: st, From: from, Effect: eff, Config: q.cfg, Known: true})
	}
	return b
}

func (q *seq) round(t *testing.T, n int, v Verdict) Committed {
	t.Helper()
	c, err := q.store.Commit(context.Background(), q.batch(t, n, v))
	if err != nil {
		t.Fatal(err)
	}
	return c
}

type outboxRow struct {
	ID, Key, Channel, Event, Status string
	Payload                         map[string]any
	Traceparent                     *string
}

func (e *testEnv) outbox(t *testing.T, user string) []outboxRow {
	t.Helper()
	rows, err := e.owner.Query(context.Background(), `SELECT id, idempotency_key, channel_id, event_type::text, status::text,
		payload, traceparent FROM outbox WHERE user_id = $1 ORDER BY created_at, event_type, idempotency_key`, user)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []outboxRow
	for rows.Next() {
		var r outboxRow
		if err := rows.Scan(&r.ID, &r.Key, &r.Channel, &r.Event, &r.Status, &r.Payload, &r.Traceparent); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func (e *testEnv) incidentID(t *testing.T, mon string) string {
	t.Helper()
	var id string
	if err := e.owner.QueryRow(context.Background(), `SELECT id FROM incidents WHERE monitor_id = $1 ORDER BY opened_at DESC LIMIT 1`, mon).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func checkPayloadShape(t *testing.T, p map[string]any, fixture string) {
	t.Helper()
	want := slices.Sorted(maps.Keys(readFixture(t, fixture)))
	if got := slices.Sorted(maps.Keys(p)); !slices.Equal(got, want) {
		t.Fatalf("payload keys %v, want %v", got, want)
	}
	if mk := slices.Sorted(maps.Keys(p["monitor"].(map[string]any))); !slices.Equal(mk, []string{"host", "id", "name"}) {
		t.Fatalf("monitor keys %v", mk)
	}
}

func byChannel(rows []outboxRow) map[string]outboxRow {
	m := map[string]outboxRow{}
	for _, r := range rows {
		m[r.Channel] = r
	}
	return m
}

func TestOpenIncidentQueuesOneRowPerSubscribedChannel(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	ch := e.subscribe(t, q.mon, user)
	c := q.round(t, 1, Down)
	if c.Alerts != 2 {
		t.Fatalf("Alerts = %d, want 2", c.Alerts)
	}
	inc := e.incidentID(t, q.mon)
	rows := e.outbox(t, user)
	got := byChannel(rows)
	if len(rows) != 2 || got[ch.ch1].ID == "" || got[ch.ch5].ID == "" {
		t.Fatalf("outbox rows %+v", rows)
	}
	all := []string{"fra", "iad", "sin"}
	for _, chID := range []string{ch.ch1, ch.ch5} {
		r := got[chID]
		if r.Key != "inc:"+inc+":DOWN:0:"+chID || r.Event != "DOWN" || r.Status != "PENDING" {
			t.Fatalf("row %+v", r)
		}
		if r.Traceparent == nil || !pipeline.ValidTraceparent(*r.Traceparent) {
			t.Fatalf("traceparent %v", r.Traceparent)
		}
		checkPayloadShape(t, r.Payload, "alert_payload_down.json")
		if r.Payload["summary"] != Diagnose("HTTP_5XX", all, all) || r.Payload["event"] != "DOWN" ||
			r.Payload["incidentId"] != inc || r.Payload["resolvedAt"] != nil || r.Payload["v"] != float64(1) {
			t.Fatalf("payload %v", r.Payload)
		}
		if m := r.Payload["monitor"].(map[string]any); m["host"] != "example.com" || m["name"] != "site" || m["id"] != q.mon {
			t.Fatalf("monitor %v", m)
		}
	}
	evs, err := e.owner.Query(context.Background(), `SELECT kind::text, coalesce(data->>'outbox_id', '') FROM incident_events
		WHERE incident_id = $1 ORDER BY id`, inc)
	if err != nil {
		t.Fatal(err)
	}
	var kinds, ids []string
	for evs.Next() {
		var k, id string
		if err := evs.Scan(&k, &id); err != nil {
			t.Fatal(err)
		}
		kinds, ids = append(kinds, k), append(ids, id)
	}
	evs.Close()
	if !slices.Equal(kinds, []string{"OPENED", "ALERT_QUEUED", "ALERT_QUEUED"}) {
		t.Fatalf("events %v", kinds)
	}
	if want := []string{got[ch.ch1].ID, got[ch.ch5].ID}; !slices.Equal(slices.Sorted(slices.Values(ids[1:])), slices.Sorted(slices.Values(want))) {
		t.Fatalf("ALERT_QUEUED names %v, want %v", ids[1:], want)
	}
}

func TestResolveQueuesRecovered(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	ch := e.subscribe(t, q.mon, user)
	q.round(t, 1, Down)
	inc := e.incidentID(t, q.mon)
	c := q.round(t, 2, Up)
	if c.Alerts != 2 {
		t.Fatalf("Alerts = %d, want 2", c.Alerts)
	}
	var rec []outboxRow
	for _, r := range e.outbox(t, user) {
		if r.Event == "RECOVERED" {
			rec = append(rec, r)
		}
	}
	got := byChannel(rec)
	if len(rec) != 2 || got[ch.ch1].ID == "" || got[ch.ch2].ID == "" {
		t.Fatalf("RECOVERED rows %+v", rec)
	}
	var opened, resolved time.Time
	if err := e.owner.QueryRow(context.Background(), `SELECT opened_at, resolved_at FROM incidents WHERE id = $1`, inc).Scan(&opened, &resolved); err != nil {
		t.Fatal(err)
	}
	for _, r := range rec {
		checkPayloadShape(t, r.Payload, "alert_payload_recovered.json")
		if r.Key != "inc:"+inc+":RECOVERED:0:"+r.Channel || r.Payload["resolvedAt"] == nil ||
			r.Payload["summary"] != RecoveredSummary(opened, resolved, "HTTP_5XX") {
			t.Fatalf("row %+v", r)
		}
	}
	if n := e.count(t, `SELECT count(*) FROM incident_events WHERE incident_id = $1 AND kind = 'RESOLVED'`, inc); n != 1 {
		t.Fatalf("%d RESOLVED events", n)
	}
	if n := e.count(t, `SELECT count(*) FROM incident_events WHERE incident_id = $1 AND kind = 'ALERT_QUEUED'`, inc); n != 4 {
		t.Fatalf("%d ALERT_QUEUED events", n)
	}
}

func TestReplayedBatchQueuesNothingNew(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	b := q.batch(t, 1, Down)
	c, err := q.store.Commit(context.Background(), b)
	if err != nil || c.Alerts != 2 {
		t.Fatalf("first: %d alerts, %v", c.Alerts, err)
	}
	before := len(e.outbox(t, user))
	c, err = q.store.Commit(context.Background(), b)
	if err != nil || c.Alerts != 0 {
		t.Fatalf("replay: %d alerts, %v", c.Alerts, err)
	}
	if after := len(e.outbox(t, user)); after != before {
		t.Fatalf("outbox %d -> %d", before, after)
	}
}

func TestOverlappingLeadersQueueOneAlert(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	// Each leader assembled its own round from an empty state, so both cross the threshold.
	b1 := q.batch(t, 1, Down)
	q.state = MonitorState{Verdict: Unknown}
	b2 := q.batch(t, 2, Down)
	stores := []*Store{{Pool: dbtest.PoolAs(t, "ka_evaluator_svc")}, {Pool: dbtest.PoolAs(t, "ka_evaluator_svc")}}
	var wg sync.WaitGroup
	errs := make([]error, 2)
	for i, b := range []*Batch{b1, b2} {
		wg.Go(func() { _, errs[i] = stores[i].Commit(context.Background(), b) })
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, q.mon); n != 1 {
		t.Fatalf("%d incidents", n)
	}
	rows := e.outbox(t, user)
	if len(rows) != 2 || len(byChannel(rows)) != 2 {
		t.Fatalf("outbox %+v", rows)
	}
}

func TestDegradedNeverQueues(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	for n := 1; n <= 6; n++ {
		if c := q.round(t, n, Degraded); c.Alerts != 0 {
			t.Fatalf("round %d queued %d", n, c.Alerts)
		}
	}
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, q.mon); n != 0 {
		t.Fatalf("%d incidents", n)
	}
	if rows := e.outbox(t, user); len(rows) != 0 {
		t.Fatalf("outbox %+v", rows)
	}
}

func TestFlappingQueuesOnePairPerIncident(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 2, 2)
	ch := e.subscribe(t, q.mon, user)
	for i, v := range []Verdict{Down, Up, Down, Up, Down, Up} {
		q.round(t, i+1, v)
	}
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, q.mon); n != 0 {
		t.Fatalf("bouncing: %d incidents", n)
	}
	for i, v := range []Verdict{Down, Down, Up, Up, Down, Down} {
		q.round(t, i+7, v)
	}
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, q.mon); n != 2 {
		t.Fatalf("%d incidents, want 2", n)
	}
	var events []string
	keys := map[string]bool{}
	for _, r := range e.outbox(t, user) {
		if r.Channel == ch.ch1 {
			events = append(events, r.Event)
			keys[r.Key] = true
		}
	}
	if !slices.Equal(events, []string{"DOWN", "RECOVERED", "DOWN"}) || len(keys) != 3 {
		t.Fatalf("ch1 events %v, %d keys", events, len(keys))
	}
}

func TestRestoredRoundGetsATraceparent(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	ch := e.subscribe(t, q.mon, user)
	ctx := context.Background()
	// Two failing votes stored with the round still open, as a crashed leader would leave them.
	a := NewAssembler()
	b := &Batch{}
	for _, pb := range verdictEntries(q.mon, sched(1), Down)[:2] {
		en, err := FromStream("1-1", pb, pipeline.NewTraceparent())
		if err != nil {
			t.Fatal(err)
		}
		ad := a.Add(en)
		b.Results = append(b.Results, StoredResult{Entry: en})
		if ad.New {
			b.NewRounds = append(b.NewRounds, ad.Round)
		}
	}
	if _, err := q.store.Commit(ctx, b); err != nil {
		t.Fatal(err)
	}
	rounds, err := q.store.LoadOpenRounds(ctx)
	if err != nil {
		t.Fatal(err)
	}
	a = NewAssembler()
	for _, r := range rounds {
		if r.Key.MonitorID == q.mon {
			a.Restore(r)
		}
	}
	a.Advance(sched(1) + 60_000)
	b = &Batch{}
	for _, r := range a.TakeReady() {
		st, eff, _ := Apply(q.state, q.cfg, r)
		b.Applied = append(b.Applied, Applied{Round: r, State: st, Effect: eff, Config: q.cfg, Known: true})
	}
	if len(b.Applied) != 1 || b.Applied[0].Effect.Open == nil {
		t.Fatalf("fixture: restored round should open an incident: %+v", b.Applied)
	}
	if c, err := q.store.Commit(ctx, b); err != nil || c.Alerts != 2 {
		t.Fatalf("%d alerts, %v", c.Alerts, err)
	}
	r := byChannel(e.outbox(t, user))[ch.ch1]
	if r.Traceparent == nil || !pipeline.ValidTraceparent(*r.Traceparent) {
		t.Fatalf("traceparent %v", r.Traceparent)
	}
}

// --- nudge ---

func TestOutboxNudgeAfterCommit(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	ctx := context.Background()
	sub := e.rdb.Subscribe(ctx, pipeline.OutboxEvents)
	t.Cleanup(func() { _ = sub.Close() })
	if _, err := sub.Receive(ctx); err != nil {
		t.Fatal(err)
	}
	s := NewService(Config{}, q.store, ackStream{}, e.rdb, slog.New(slog.NewTextHandler(io.Discard, nil)))
	run := func(n int, v Verdict) {
		b := q.batch(t, n, v)
		c, err := q.store.Commit(ctx, b)
		if err != nil {
			t.Fatal(err)
		}
		var items []item
		for _, sr := range b.Results {
			items = append(items, item{msg: redis.XMessage{ID: "1-1"}, entry: sr.Entry})
		}
		s.afterCommit(ctx, items, b, c)
	}
	run(1, Down) // opens: queues rows
	select {
	case m := <-sub.Channel():
		var ev kapb.OutboxEvent
		if err := kapb.UnmarshalJSON([]byte(m.Payload), &ev); err != nil || !pipeline.ValidTraceparent(ev.GetTraceparent()) {
			t.Fatalf("nudge %q: %v", m.Payload, err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no nudge")
	}
	run(2, Down) // still down: nothing queued
	select {
	case m := <-sub.Channel():
		t.Fatalf("unexpected nudge %q", m.Payload)
	case <-time.After(500 * time.Millisecond):
	}
}

// ackCounter counts acknowledged entries.
type ackCounter struct {
	Stream
	mu  sync.Mutex
	ids []string
}

func (a *ackCounter) Ack(_ context.Context, ids []string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.ids = append(a.ids, ids...)
	return nil
}
func (*ackCounter) Trim(context.Context) error { return nil }

func TestNudgeFailureIsCounted(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	rdb := redis.NewClient(&redis.Options{Addr: addr, MaxRetries: -1, DialTimeout: 200 * time.Millisecond})
	t.Cleanup(func() { _ = rdb.Close() })
	met, collect := newTestMetrics(t)
	st := &ackCounter{}
	s := NewService(Config{Metrics: met}, nil, st, rdb, slog.New(slog.NewTextHandler(io.Discard, nil)))
	e := Entry{ID: "1-0", Source: kapb.ResultEntry_SOURCE_PROBE, Traceparent: pipeline.NewTraceparent(),
		Result: &kapb.CheckResult{MonitorId: "6f1c1d1e-0000-4000-8000-000000000001", Region: "fra", ScheduledAtMs: 1000, Ok: true}}
	s.afterCommit(context.Background(), []item{{msg: redis.XMessage{ID: e.ID}, entry: e}}, &Batch{}, Committed{Alerts: 1})
	rm := collect()
	if n := counter(t, rm, "redis_publish_errors_total", attribute.String("channel", "ka:events:outbox")); n != 1 {
		t.Fatalf("redis_publish_errors_total{outbox} = %d", n)
	}
	if !slices.Equal(st.ids, []string{"1-0"}) {
		t.Fatalf("acked %v", st.ids)
	}
}

// A round already in flight when the monitor is deleted must not open an incident for it: the API deletes a
// deleted monitor's incidents, and one opened afterwards would stay open for good.
func TestNoIncidentForADeletedMonitor(t *testing.T) {
	e := newEnv(t)
	q, user := e.seq(t, 1, 1)
	e.subscribe(t, q.mon, user)
	if _, err := e.owner.Exec(context.Background(), `UPDATE monitors SET deleted_at = now() WHERE id = $1`, q.mon); err != nil {
		t.Fatal(err)
	}
	c := q.round(t, 1, Down)
	if c.Alerts != 0 {
		t.Fatalf("Alerts = %d, want 0", c.Alerts)
	}
	var n int
	if err := e.owner.QueryRow(context.Background(), `SELECT count(*) FROM incidents WHERE monitor_id = $1`, q.mon).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("incidents = %d, want 0", n)
	}
	if rows := e.outbox(t, user); len(rows) != 0 {
		t.Fatalf("outbox rows %+v", rows)
	}
}
