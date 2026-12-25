package evaluator

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/telemetry/telemetrytest"
)

// The entries of a cron job, as the scheduler's PingEntry and MissEntry build them.

func hbEntry(mon, probe string, at int64, src kapb.ResultEntry_Source) *kapb.ResultEntry {
	return &kapb.ResultEntry{
		Source:          src,
		Result:          &kapb.CheckResult{RoundId: "r", MonitorId: mon, Region: "hb", ProbeId: probe, ScheduledAtMs: at, StartedAtMs: at},
		ExpectedRegions: []string{"hb"}, Quorum: 1, DeadlineMs: at, ReceivedAtMs: at,
	}
}

func hbPing(mon string, at int64) *kapb.ResultEntry {
	e := hbEntry(mon, "api", at, kapb.ResultEntry_SOURCE_HEARTBEAT_PING)
	e.Result.Ok, e.Result.Timings = true, &kapb.Timings{TotalMs: ptr(int32(90_000))}
	return e
}

func hbFail(mon string, at int64) *kapb.ResultEntry {
	e := hbEntry(mon, "api", at, kapb.ResultEntry_SOURCE_HEARTBEAT_PING)
	e.Result.ErrorClass = "HEARTBEAT_FAILED"
	return e
}

func hbMiss(mon string, at int64) *kapb.ResultEntry {
	e := hbEntry(mon, "scheduler", at, kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED)
	e.Result.ErrorClass = "HEARTBEAT_MISSED"
	return e
}

func hbGap(mon string, at int64) *kapb.ResultEntry {
	e := hbEntry(mon, "scheduler", at, kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE)
	e.Result.ErrorClass, e.Result.ErrorDetail = "PROBE_UNAVAILABLE", "INGEST_GAP"
	return e
}

func fromStream(t *testing.T, pb *kapb.ResultEntry) Entry {
	t.Helper()
	e, err := FromStream("1-0", pb, "tp")
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func TestFromStreamHeartbeat(t *testing.T) {
	mut := func(e *kapb.ResultEntry, f func(*kapb.ResultEntry)) *kapb.ResultEntry { f(e); return e }
	city := func(e *kapb.ResultEntry) { e.Result.Region, e.ExpectedRegions = "fra", []string{"fra"} }
	cases := []struct {
		name string
		e    *kapb.ResultEntry
		ok   bool
	}{
		{"ping", hbPing("m", 1000), true},
		{"failed ping", hbFail("m", 1000), true},
		{"miss", hbMiss("m", 1000), true},
		{"ingest gap", hbGap("m", 1000), true},
		{"ping from a city", mut(hbPing("m", 1000), city), false},
		{"miss from a city", mut(hbMiss("m", 1000), city), false},
		{"probe from hb", mut(hbPing("m", 1000), func(e *kapb.ResultEntry) { e.Source = kapb.ResultEntry_SOURCE_PROBE }), false},
		{"hb among cities", mut(hbPing("m", 1000), func(e *kapb.ResultEntry) { e.ExpectedRegions = []string{"hb", "fra"} }), false},
		{"probe with hb expected", probeEntry(func(e *kapb.ResultEntry) { e.ExpectedRegions = []string{"fra", "hb"} }), false},
		{"miss that is ok", mut(hbMiss("m", 1000), func(e *kapb.ResultEntry) { e.Result.Ok = true }), false},
		{"ping without a time", hbPing("m", 0), false},
	}
	for _, c := range cases {
		got, err := FromStream("1-0", c.e, "tp")
		if (err == nil) != c.ok {
			t.Errorf("%s: err = %v, want ok %v", c.name, err, c.ok)
		}
		if err == nil && (got.Source != c.e.Source || got.ReceivedAtMs != 1000 || got.DeadlineMs != 1000 || got.DispatchedAtMs != 0) {
			t.Errorf("%s: %+v", c.name, got)
		}
	}
}

// Both places that rebuild a vote, from the stream and from Postgres, ask votes.
func TestVotesAndSourceNames(t *testing.T) {
	want := map[kapb.ResultEntry_Source]struct {
		name  string
		votes bool
	}{
		kapb.ResultEntry_SOURCE_PROBE:             {"PROBE", true},
		kapb.ResultEntry_SOURCE_HEARTBEAT_PING:    {"HEARTBEAT_PING", true},
		kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED:  {"HEARTBEAT_MISSED", true},
		kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE: {"PROBE_UNAVAILABLE", false},
	}
	for src, w := range want {
		if got := sourceName(src); got != w.name {
			t.Errorf("sourceName(%s) = %q", src, got)
		}
		if got := sourceFromName(w.name); got != src {
			t.Errorf("sourceFromName(%q) = %s", w.name, got)
		}
		if votes(src) != w.votes {
			t.Errorf("votes(%s) = %v", src, !w.votes)
		}
	}
	for _, src := range []kapb.ResultEntry_Source{kapb.ResultEntry_SOURCE_UNSPECIFIED, kapb.ResultEntry_SOURCE_WATERMARK, sourceFromName("NEW")} {
		if votes(src) {
			t.Errorf("votes(%s)", src)
		}
	}
}

// job runs one cron job through the assembler and the state machine, as Service.attempt does.
type job struct {
	t     *testing.T
	asm   *Assembler
	state MonitorState
}

func newJob(t *testing.T) *job {
	return &job{t: t, asm: NewAssembler(), state: MonitorState{Verdict: Unknown}}
}

// step adds one batch and returns the effects of the rounds it applied.
func (j *job) step(entries ...*kapb.ResultEntry) (out []Effect) {
	j.t.Helper()
	for _, pb := range entries {
		if ad := j.asm.Add(fromStream(j.t, pb)); ad.Late {
			j.t.Fatal("a cron job entry counts as late")
		}
	}
	return j.apply()
}

func (j *job) apply() (out []Effect) {
	for _, r := range j.asm.TakeReady() {
		next, eff, applied := Apply(j.state, MonitorConfig{FailureThreshold: 1, RecoveryThreshold: 1}, r)
		if applied {
			j.state = next
			out = append(out, eff)
		}
	}
	return out
}

func (j *job) want(verdict Verdict, lastMs int64, open bool) {
	j.t.Helper()
	if s := j.state; s.Verdict != verdict || s.LastRoundAt.UnixMilli() != lastMs || s.OpenIncident != open || len(s.Regions) != 0 {
		j.t.Fatalf("state %+v, want %s at %d, incident %v, no region chips", s, verdict, lastMs, open)
	}
}

func opens(effs []Effect, class string) bool {
	return len(effs) == 1 && effs[0].Open != nil && effs[0].Open.ErrorClass == class && !effs[0].Resolve
}

func TestMissOpensIncidentAtOnce(t *testing.T) {
	j := newJob(t)
	j.step(hbPing("m", 1000))
	j.want(Up, 1000, false)
	effs := j.step(hbMiss("m", 5000)) // no watermark needed: its one region has answered
	if !opens(effs, "HEARTBEAT_MISSED") || effs[0].Open.FirstFailureAt.UnixMilli() != 5000 || !slices.Equal(effs[0].Open.FailingRegions, []string{"hb"}) {
		t.Fatalf("effects %+v", effs)
	}
	j.want(Down, 5000, true)
	if effs := j.step(hbMiss("m", 9000)); len(effs) != 1 || effs[0] != (Effect{}) {
		t.Fatalf("second miss: %+v", effs)
	}
	j.want(Down, 9000, true)
}

func TestPingResolves(t *testing.T) {
	j := newJob(t)
	j.step(hbMiss("m", 5000))
	if effs := j.step(hbPing("m", 5001)); len(effs) != 1 || !effs[0].Resolve {
		t.Fatalf("effects %+v", effs)
	}
	j.want(Up, 5001, false)

	// A backlog: the miss and the late ping in one batch, in either order.
	for _, es := range [][]*kapb.ResultEntry{{hbMiss("m", 5000), hbPing("m", 6000)}, {hbPing("m", 6000), hbMiss("m", 5000)}} {
		j := newJob(t)
		if effs := j.step(es...); len(effs) != 2 || effs[0].Open == nil || !effs[1].Resolve {
			t.Fatalf("effects %+v", effs)
		}
		j.want(Up, 6000, false)
	}
}

func TestFailPing(t *testing.T) {
	j := newJob(t)
	j.step(hbPing("m", 1000))
	if effs := j.step(hbFail("m", 2000)); !opens(effs, "HEARTBEAT_FAILED") {
		t.Fatalf("effects %+v", effs)
	}
	j.step(hbMiss("m", 5000))
	j.want(Down, 5000, true)
	if effs := j.step(hbPing("m", 6000)); len(effs) != 1 || !effs[0].Resolve {
		t.Fatalf("effects %+v", effs)
	}
}

func TestOlderHeartbeatChangesNothing(t *testing.T) {
	j := newJob(t)
	j.step(hbMiss("m", 5000))
	before := j.state
	for _, e := range []*kapb.ResultEntry{hbPing("m", 4000), hbFail("m", 3000), hbGap("m", 2000)} {
		if effs := j.step(e); len(effs) != 0 {
			t.Fatalf("applied an older round: %+v", effs)
		}
	}
	if !reflect.DeepEqual(j.state, before) {
		t.Fatalf("state %+v, was %+v", j.state, before)
	}
	j.step(hbPing("m", 6000))
	if effs := j.step(hbFail("m", 5500)); len(effs) != 0 {
		t.Fatalf("an older failure reopened: %+v", effs)
	}
	if effs := j.step(hbPing("m", 6000)); len(effs) != 0 { // repeated
		t.Fatalf("a repeated ping was applied: %+v", effs)
	}
	j.want(Up, 6000, false)
}

func TestUnknownHeartbeatHoldsState(t *testing.T) {
	j := newJob(t)
	j.step(hbGap("m", 1000))
	j.want(Unknown, 1000, false)
	j.step(hbPing("m", 2000))
	up := j.state
	if effs := j.step(hbGap("m", 5000)); len(effs) != 1 || effs[0] != (Effect{}) {
		t.Fatalf("effects %+v", effs)
	}
	j.want(Up, 5000, false)
	if j.state.ConsecutiveUp != up.ConsecutiveUp || !j.state.VerdictSince.Equal(up.VerdictSince) {
		t.Fatalf("state %+v, was %+v", j.state, up)
	}
	j.step(hbMiss("m", 9000))
	if effs := j.step(hbGap("m", 13000)); len(effs) != 1 || effs[0] != (Effect{}) {
		t.Fatalf("effects %+v", effs)
	}
	j.want(Down, 13000, true)
	if j.state.ConsecutiveDown != 1 {
		t.Fatalf("ConsecutiveDown = %d", j.state.ConsecutiveDown)
	}
}

func TestHeartbeatNotInLatencyMetric(t *testing.T) {
	met, collect := newTestMetrics(t)
	a := NewAssembler()
	a.Add(fromStream(t, hbPing("m", 1000)))
	a.Add(fromStream(t, hbMiss("m", 2000)))
	for _, r := range regions3 {
		a.Add(vote("web", 1000, r, true, 99_000))
	}
	var applied []Applied
	for _, r := range a.TakeReady() {
		applied = append(applied, Applied{Round: r})
	}
	met.Committed(time.UnixMilli(100_000), 5, applied)
	rm := collect()
	m, ok := telemetrytest.Find(rm, "result_to_verdict_ms")
	if !ok {
		t.Fatal("result_to_verdict_ms missing")
	}
	pts := m.Data.(metricdata.Histogram[float64]).DataPoints
	if len(pts) != 1 || pts[0].Count != 1 || pts[0].Sum != 1000 {
		t.Fatalf("result_to_verdict_ms %+v, want only the HTTP round", pts)
	}
	if n := counter(t, rm, "round_verdicts_total", attribute.String("verdict", "DOWN")); n != 1 {
		t.Fatalf("round_verdicts_total DOWN = %d", n)
	}
}

func TestHeartbeatDiagnosis(t *testing.T) {
	at := func(h, m, s int) time.Time {
		return time.Date(2026, 12, 22, h, m, s, 0, time.FixedZone("CET", 3600)).Add(time.Hour) // shown in UTC
	}
	for _, c := range [][2]string{
		{DiagnoseHeartbeat("HEARTBEAT_MISSED", at(3, 5, 0)), "No ping by 03:05 UTC. The job may not have run, or it stopped before the ping."},
		{DiagnoseHeartbeat("HEARTBEAT_FAILED", at(3, 1, 59)), "The job reported a failure at 03:01 UTC."},
		{RecoveredHeartbeat("HEARTBEAT_MISSED", at(3, 5, 0), at(3, 41, 0)), "Pinged again at 03:41 UTC, after 36 minutes."},
		{RecoveredHeartbeat("HEARTBEAT_FAILED", at(3, 1, 0), at(4, 1, 0)), "The job succeeded at 04:01 UTC."},
	} {
		if c[0] != c[1] {
			t.Errorf("got  %q\nwant %q", c[0], c[1])
		}
	}
	for d, want := range map[time.Duration]string{
		-time.Minute:                    "less than a minute",
		20 * time.Second:                "less than a minute",
		time.Minute:                     "1 minute",
		59 * time.Minute:                "59 minutes",
		time.Hour:                       "1 hour",
		100 * time.Minute:               "1 hour 40 minutes",
		2 * time.Hour:                   "2 hours",
		2*time.Hour + time.Minute:       "2 hours 1 minute",
		24 * time.Hour:                  "1 day",
		25 * time.Hour:                  "1 day 1 hour",
		47*time.Hour + 45*time.Minute:   "2 days",
		72 * time.Hour:                  "3 days",
		76*time.Hour + 10*time.Minute:   "3 days 4 hours",
		30*24*time.Hour + 5*time.Minute: "30 days",
	} {
		if got := outageLength(at(3, 5, 0), at(3, 5, 0).Add(d)); got != want {
			t.Errorf("%s: %q, want %q", d, got, want)
		}
	}
	// 03:05:50 to 03:41:10 reads as 36 minutes, like the times next to it.
	if got := outageLength(at(3, 5, 50), at(3, 41, 10)); got != "36 minutes" {
		t.Error(got)
	}
}

func TestMissedPayloadMatchesSharedFixture(t *testing.T) {
	class, deadline := "HEARTBEAT_MISSED", time.Date(2026, 12, 22, 3, 5, 0, 0, time.UTC)
	b, err := payloadJSON(AlertPayload{
		Event: "DOWN", IncidentID: "3f6c2a1e-8b4d-4c7a-9e21-5d0f6b7a8c90",
		Monitor:    PayloadMonitor{ID: "7a1d9c3e-2f4b-4e8a-b6c5-0d1e2f3a4b5c", Name: "Nightly backup", Host: hostOf("")},
		ErrorClass: &class, FailingRegions: []string{"hb"}, ExpectedRegions: []string{"hb"},
		Summary: DiagnoseHeartbeat(class, deadline), FirstFailureAt: deadline, OpenedAt: deadline.Add(3 * time.Second),
	})
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]any
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if want := readFixture(t, "alert_payload_missed.json"); !reflect.DeepEqual(got, want) {
		t.Fatalf("\n got %v\nwant %v", got, want)
	}
}

// --- database tests ---

// newCron creates a user with one cron job whose last ping is pingAt and isn't processed yet.
func (e *testEnv) newCron(t *testing.T, pingAt int64) (mon, user string) {
	t.Helper()
	ctx := context.Background()
	if err := e.owner.QueryRow(ctx, `INSERT INTO users (email, password_hash) VALUES ('ev-' || gen_random_uuid() || '@test.io', 'h') RETURNING id`).Scan(&user); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = e.owner.Exec(ctx, `DELETE FROM users WHERE id = $1`, user)
		_, _ = e.owner.Exec(ctx, `DELETE FROM check_results WHERE monitor_id = $1`, mon)
		_, _ = e.owner.Exec(ctx, `DELETE FROM rounds WHERE monitor_id = $1`, mon)
	})
	if err := e.owner.QueryRow(ctx, `INSERT INTO monitors (user_id, type, name, regions, failure_threshold, recovery_threshold)
		VALUES ($1, 'HEARTBEAT', 'Nightly backup', '{}', 1, 1) RETURNING id`, user).Scan(&mon); err != nil {
		t.Fatal(err)
	}
	if _, err := e.owner.Exec(ctx, `INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s, last_ping_at, last_ping_ok)
		VALUES ($1, sha256($2), 'abcd', 3600, $3, true)`, mon, []byte(mon), time.UnixMilli(pingAt)); err != nil {
		t.Fatal(err)
	}
	return mon, user
}

// processed returns heartbeats.processed_ping_at in ms; 0 for NULL.
func (e *testEnv) processed(t *testing.T, mon string) int64 {
	t.Helper()
	var at *time.Time
	if err := e.owner.QueryRow(context.Background(), `SELECT processed_ping_at FROM heartbeats WHERE monitor_id = $1`, mon).Scan(&at); err != nil {
		t.Fatal(err)
	}
	if at == nil {
		return 0
	}
	return at.UnixMilli()
}

func (e *testEnv) waitProcessed(t *testing.T, mon string, at int64) {
	t.Helper()
	waitFor(t, "ping processed", func() bool { return e.processed(t, mon) == at })
}

func (e *testEnv) wantState(t *testing.T, mon, verdict string, last int64) {
	t.Helper()
	if n := e.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND verdict = $2::verdict AND last_round_at = $3
		AND region_status = '{}'::jsonb`, mon, verdict, time.UnixMilli(last)); n != 1 {
		t.Fatalf("monitor_state is not %s at %d without region chips", verdict, last)
	}
}

func (e *testEnv) incidents(t *testing.T, mon, status string) int {
	t.Helper()
	return e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = $2::incident_status`, mon, status)
}

func TestCronJobMissAndRecovery(t *testing.T) {
	e := newEnv(t)
	ping, deadline, late := sched(0)+123, sched(1), sched(4)
	mon, user := e.newCron(t, ping)
	ch := e.channel(t, user, "DISCORD", true, false)
	e.policy(t, mon, ch, user, "DOWN", "RECOVERED")
	lead(t, e.service(e.consumer("new")))

	e.add(t, hbPing(mon, ping))
	e.waitProcessed(t, mon, ping)
	if n := e.count(t, `SELECT count(*) FROM heartbeats WHERE monitor_id = $1 AND processed_ping_at = last_ping_at`, mon); n != 1 {
		t.Fatal("processed_ping_at isn't exactly last_ping_at")
	}
	e.wantState(t, mon, "UP", ping)

	e.add(t, hbMiss(mon, deadline))
	e.waitClosed(t, mon, deadline)
	e.wantState(t, mon, "DOWN", deadline)
	if e.incidents(t, mon, "OPEN") != 1 || e.processed(t, mon) != ping {
		t.Fatal("want one open incident, and a miss must not count as a processed ping")
	}

	e.add(t, hbGap(mon, sched(2)))
	if v, _, reporting := e.waitClosed(t, mon, sched(2)); v != "UNKNOWN" || reporting != 0 {
		t.Fatalf("ingest gap: %s with %d votes", v, reporting)
	}
	e.wantState(t, mon, "DOWN", sched(2))
	if e.incidents(t, mon, "OPEN") != 1 {
		t.Fatal("an ingest gap changed the incident")
	}

	e.add(t, hbPing(mon, late))
	e.waitProcessed(t, mon, late)
	e.wantState(t, mon, "UP", late)
	if e.incidents(t, mon, "RESOLVED") != 1 || e.incidents(t, mon, "OPEN") != 0 {
		t.Fatal("the late ping didn't resolve the incident")
	}

	if n := e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1 AND region = 'hb' AND NOT late AND (scheduled_at, source) IN
		(($2, 'HEARTBEAT_PING'), ($3, 'HEARTBEAT_MISSED'), ($4, 'PROBE_UNAVAILABLE'), ($5, 'HEARTBEAT_PING'))`,
		mon, time.UnixMilli(ping), time.UnixMilli(deadline), time.UnixMilli(sched(2)), time.UnixMilli(late)); n != 4 {
		t.Fatalf("%d results with the right source, want 4", n)
	}
	if n := e.count(t, `SELECT count(*) FROM rounds WHERE monitor_id = $1 AND dispatched_at IS NULL AND close_reason = 'ALL_REPORTED'`, mon); n != 4 {
		t.Fatalf("%d rounds closed ALL_REPORTED, want 4", n)
	}
	rows := e.outbox(t, user)
	if len(rows) != 2 || rows[0].Event != "DOWN" || rows[1].Event != "RECOVERED" {
		t.Fatalf("outbox %+v", rows)
	}
	for i, want := range []string{
		"No ping by " + clock(time.UnixMilli(deadline)) + ". The job may not have run, or it stopped before the ping.",
		"Pinged again at " + clock(time.UnixMilli(late)) + ", after 3 minutes.",
	} {
		p := rows[i].Payload
		checkPayloadShape(t, p, "alert_payload_missed.json")
		if p["summary"] != want || p["errorClass"] != "HEARTBEAT_MISSED" || p["monitor"].(map[string]any)["host"] != "" ||
			!reflect.DeepEqual(p["failingRegions"], []any{"hb"}) || !reflect.DeepEqual(p["expectedRegions"], []any{"hb"}) {
			t.Fatalf("payload %v, want summary %q", p, want)
		}
	}
}

// The incident keeps the class that opened it, so its recovery answers the DOWN message.
func TestFailedThenMissedRecoversAsFailed(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newCron(t, sched(1))
	ch := e.channel(t, user, "SLACK", true, false)
	e.policy(t, mon, ch, user, "DOWN", "RECOVERED")
	lead(t, e.service(e.consumer("new")))
	e.add(t, hbFail(mon, sched(1)), hbMiss(mon, sched(2)))
	e.waitClosed(t, mon, sched(2))
	e.add(t, hbPing(mon, sched(3)))
	e.waitProcessed(t, mon, sched(3))
	rows := e.outbox(t, user)
	if len(rows) != 2 ||
		rows[0].Payload["summary"] != "The job reported a failure at "+clock(time.UnixMilli(sched(1)))+"." ||
		rows[1].Payload["summary"] != "The job succeeded at "+clock(time.UnixMilli(sched(3)))+"." {
		t.Fatalf("outbox %+v", rows)
	}
}

func TestOlderPingIsConfirmedButChangesNoState(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newCron(t, sched(1))
	lead(t, e.service(e.consumer("new")))
	e.add(t, hbMiss(mon, sched(3)))
	e.waitClosed(t, mon, sched(3))
	e.add(t, hbPing(mon, sched(1)))
	e.waitProcessed(t, mon, sched(1))
	e.wantState(t, mon, "DOWN", sched(3))
	if e.incidents(t, mon, "OPEN") != 1 {
		t.Fatal("an older ping resolved the incident")
	}

	e.add(t, hbPing(mon, sched(4)))
	e.waitProcessed(t, mon, sched(4))
	e.add(t, hbFail(mon, sched(2)))
	e.waitClosed(t, mon, sched(2))
	e.waitAcked(t)
	e.wantState(t, mon, "UP", sched(4))
	if got := e.processed(t, mon); got != sched(4) {
		t.Fatalf("processed_ping_at moved back to %d", got)
	}
	if open, all := e.incidents(t, mon, "OPEN"), e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, mon); open != 0 || all != 1 {
		t.Fatalf("%d open of %d incidents, want 0 of 1", open, all)
	}
}

func TestRepeatedPingIsConfirmed(t *testing.T) {
	e := newEnv(t)
	at := sched(1) + 7
	mon, _ := e.newCron(t, at)
	lead(t, e.service(e.consumer("new")))
	e.add(t, hbPing(mon, at))
	e.waitProcessed(t, mon, at)
	snapshot := func() (out string) {
		t.Helper()
		if err := e.owner.QueryRow(context.Background(), `SELECT concat_ws('|',
			(SELECT count(*) FROM check_results WHERE monitor_id = $1), (SELECT string_agg(r::text, ';') FROM rounds r WHERE monitor_id = $1),
			(SELECT s::text FROM monitor_state s WHERE monitor_id = $1), (SELECT count(*) FROM incidents WHERE monitor_id = $1))`, mon).Scan(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	before := snapshot()
	if _, err := e.owner.Exec(context.Background(), `UPDATE heartbeats SET processed_ping_at = NULL WHERE monitor_id = $1`, mon); err != nil {
		t.Fatal(err)
	}
	e.add(t, hbPing(mon, at))
	e.waitProcessed(t, mon, at)
	if after := snapshot(); after != before {
		t.Fatalf("a repeated ping changed more than processed_ping_at:\n%s\n%s", before, after)
	}
}

func TestProcessedPingInSameTransaction(t *testing.T) {
	e := newEnv(t)
	at := sched(1) + 999
	mon, user := e.newCron(t, at)
	store := &Store{Pool: e.pool}
	batch := func() *Batch {
		return batchFor(t, MonitorConfig{UserID: user, FailureThreshold: 1, RecoveryThreshold: 1}, hbPing(mon, at))
	}
	stored := func() int {
		return e.count(t, `SELECT (SELECT count(*) FROM check_results WHERE monitor_id = $1) + (SELECT count(*) FROM rounds WHERE monitor_id = $1)
			+ (SELECT count(*) FROM monitor_state WHERE monitor_id = $1)`, mon)
	}
	// Someone holds the heartbeat's row, so the commit gets as far as confirming the ping and fails there.
	ctx := context.Background()
	tx, err := e.owner.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM heartbeats WHERE monitor_id = $1 FOR UPDATE`, mon); err != nil {
		t.Fatal(err)
	}
	short, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if _, err := store.Commit(short, batch()); err == nil {
		t.Fatal("the commit didn't wait for the heartbeat's row")
	}
	if n, p := stored(), e.processed(t, mon); n != 0 || p != 0 {
		t.Fatalf("a failed commit left %d rows and processed_ping_at %d", n, p)
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Commit(ctx, batch()); err != nil {
		t.Fatal(err)
	}
	if n, p := stored(), e.processed(t, mon); n != 3 || p != at {
		t.Fatalf("%d rows and processed_ping_at %d, want 3 and %d", n, p, at)
	}
}

func TestSeveralPingsInOneBatchConfirmTheNewest(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newCron(t, sched(3))
	other, _ := e.newCron(t, sched(2))
	b := batchFor(t, MonitorConfig{UserID: user, FailureThreshold: 1, RecoveryThreshold: 1},
		hbPing(mon, sched(3)), hbPing(mon, sched(1)), hbPing(mon, sched(3)))
	b.Results = append(b.Results, StoredResult{Entry: fromStream(t, hbFail(other, sched(2)))})
	if _, err := (&Store{Pool: e.pool}).Commit(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if a, o := e.processed(t, mon), e.processed(t, other); a != sched(3) || o != sched(2) {
		t.Fatalf("processed_ping_at %d and %d, want %d and %d", a, o, sched(3), sched(2))
	}
}

// Rounds that a crashed leader stored but never closed.
func TestRestoreOpenHeartbeatRound(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newCron(t, sched(1))
	ctx := context.Background()
	for _, r := range []struct {
		at                   int64
		source, probe, class string
	}{
		{sched(1), "HEARTBEAT_PING", "api", "HEARTBEAT_FAILED"},
		{sched(2), "HEARTBEAT_MISSED", "scheduler", "HEARTBEAT_MISSED"},
		{sched(3), "PROBE_UNAVAILABLE", "scheduler", "PROBE_UNAVAILABLE"},
	} {
		at := time.UnixMilli(r.at)
		if _, err := e.owner.Exec(ctx, `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at)
			VALUES ($1::timestamptz, $2, '{hb}', 1, $1::timestamptz)`, at, mon); err != nil {
			t.Fatal(err)
		}
		if _, err := e.owner.Exec(ctx, `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
			VALUES ($1::timestamptz, $2, 'hb', $3::result_source, $4, $1::timestamptz, $1::timestamptz, false, $5)`, at, mon, r.source, r.probe, r.class); err != nil {
			t.Fatal(err)
		}
	}
	lead(t, e.service(e.consumer("new")))
	e.add(t, hbFail(mon, sched(1))) // published again: never confirmed
	e.waitProcessed(t, mon, sched(1))
	for n, want := range map[int]string{1: "DOWN", 2: "DOWN", 3: "UNKNOWN"} {
		if v, reason, _ := e.waitClosed(t, mon, sched(n)); v != want || reason != ReasonAllReported {
			t.Errorf("round %d = %s/%s, want %s/ALL_REPORTED", n, v, reason, want)
		}
	}
	e.wantState(t, mon, "DOWN", sched(3))
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = 'OPEN' AND error_class = 'HEARTBEAT_FAILED'`, mon); n != 1 {
		t.Fatalf("%d open incidents with the first round's class, want 1", n)
	}
}

// A job created after the evaluator loaded its monitors, whose event was missed.
func TestFirstPingOfAnUnknownCronJob(t *testing.T) {
	e := newEnv(t)
	s := e.service(e.consumer("new"))
	lead(t, s)
	waitFor(t, "monitors loaded", func() bool {
		n, _ := e.rdb.PubSubNumSub(context.Background(), e.events).Result()
		return n[e.events] > 0
	})
	mon, _ := e.newCron(t, sched(1))
	if _, ok := s.monitorConfig(mon); ok {
		t.Fatal("fixture: the evaluator already knows the job")
	}
	e.add(t, hbFail(mon, sched(1)))
	e.waitProcessed(t, mon, sched(1))
	e.wantState(t, mon, "DOWN", sched(1))
	if e.incidents(t, mon, "OPEN") != 1 {
		t.Fatal("the first ping, a failure, opened no incident")
	}
}
