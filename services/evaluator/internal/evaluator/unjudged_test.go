package evaluator

import (
	"context"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// hbLateMiss is a run missed at deadline and reported by a second look at `at`, as the scheduler's
// LaterMissEntry builds it.
func hbLateMiss(mon string, deadline, at int64) *kapb.ResultEntry {
	e := hbMiss(mon, at)
	e.Result.StartedAtMs = deadline
	return e
}

func TestUnjudgedDeadline(t *testing.T) {
	at := 100 * day.Milliseconds()
	for _, c := range []struct {
		name          string
		src           kapb.ResultEntry_Source
		started, want int64
	}{
		{"normal miss", kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED, at, 0},
		{"second look", kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED, at - 3_600_000, at - 3_600_000},
		{"not set", kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED, 0, 0},
		{"later", kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED, at + 1, 0},
		{"40 days", kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED, at - maxUnjudged.Milliseconds(), at - maxUnjudged.Milliseconds()},
		{"over 40 days", kapb.ResultEntry_SOURCE_HEARTBEAT_MISSED, at - maxUnjudged.Milliseconds() - 1, 0},
		{"gap", kapb.ResultEntry_SOURCE_PROBE_UNAVAILABLE, at - 1000, 0},
	} {
		if got := unjudgedDeadline(c.src, c.started, at); got != c.want {
			t.Errorf("%s: %d, want %d", c.name, got, c.want)
		}
		e := hbLateMiss("m", c.started, at)
		if _, err := FromStream("1-0", e, "tp"); err != nil {
			t.Errorf("%s: rejected: %v", c.name, err)
		}
	}
}

func TestUnjudgedRunFailsAtItsDeadline(t *testing.T) {
	j := newJob(t)
	j.step(hbPing("m", 1000))
	if effs := j.step(hbGap("m", 5000)); len(effs) != 1 || effs[0] != (Effect{}) {
		t.Fatalf("gap: %+v", effs)
	}
	effs := j.step(hbLateMiss("m", 5000, 8000))
	if !opens(effs, "HEARTBEAT_MISSED") || effs[0].Open.FirstFailureAt.UnixMilli() != 5000 {
		t.Fatalf("effects %+v", effs)
	}
	j.want(Down, 8000, true)
	if since := j.state.VerdictSince.UnixMilli(); since != 5000 {
		t.Fatalf("down since %d, the incident since 5000", since)
	}
	if effs := j.step(hbLateMiss("m", 5000, 8000)); len(effs) != 0 {
		t.Fatalf("repeated: %+v", effs)
	}
	if effs := j.step(hbLateMiss("m", 9000, 12000)); len(effs) != 1 || effs[0].Open != nil {
		t.Fatalf("the next run opened a second incident: %+v", effs)
	}
}

func TestDiagnoseUnjudged(t *testing.T) {
	got := DiagnoseUnjudged(time.Date(2026, 12, 22, 3, 5, 0, 0, time.UTC))
	if want := "No ping by 03:05 UTC. We couldn't receive pings around that time, so one may have been lost. None has come since."; got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
}

// --- database tests ---

func TestUnjudgedRunOpensOneIncident(t *testing.T) {
	e := newEnv(t)
	ping, deadline, look, back := sched(0), sched(1), sched(3), sched(5)
	mon, user := e.newCron(t, ping)
	e.policy(t, mon, e.channel(t, user, "DISCORD", true, false), user, "DOWN", "RECOVERED")
	lead(t, e.service(e.consumer("new")))

	e.add(t, hbPing(mon, ping), hbGap(mon, deadline))
	if v, _, _ := e.waitClosed(t, mon, deadline); v != "UNKNOWN" {
		t.Fatalf("round at the deadline: %s", v)
	}
	if e.incidents(t, mon, "OPEN") != 0 {
		t.Fatal("an unjudged run opened an incident")
	}
	e.add(t, hbLateMiss(mon, deadline, look))
	e.waitClosed(t, mon, look)
	e.add(t, hbLateMiss(mon, deadline, look))
	e.waitAcked(t)
	e.wantState(t, mon, "DOWN", look)
	if n := e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status = 'OPEN' AND first_failure_at = $2`,
		mon, time.UnixMilli(deadline)); n != 1 {
		t.Fatalf("%d open incidents that began at the deadline, want 1", n)
	}
	e.add(t, hbPing(mon, back))
	e.waitProcessed(t, mon, back)
	rows := e.outbox(t, user)
	if len(rows) != 2 || rows[0].Event != "DOWN" || rows[1].Event != "RECOVERED" ||
		rows[0].Payload["summary"] != DiagnoseUnjudged(time.UnixMilli(deadline)) ||
		rows[1].Payload["summary"] != "Pinged again at "+clock(time.UnixMilli(back))+", after 4 minutes." {
		t.Fatalf("outbox %+v", rows)
	}
}

// A second look that a crashed leader stored but didn't close.
func TestRestoredUnjudgedRun(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newCron(t, sched(0))
	deadline, look := time.UnixMilli(sched(1)), time.UnixMilli(sched(3))
	e.exec(t, `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at)
		VALUES ($1::timestamptz, $2, '{hb}', 1, $1::timestamptz)`, look, mon)
	e.exec(t, `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
		VALUES ($1::timestamptz, $2, 'hb', 'HEARTBEAT_MISSED', 'scheduler', $3::timestamptz, $1::timestamptz, false, 'HEARTBEAT_MISSED')`, look, mon, deadline)
	rounds, err := (&Store{Pool: e.pool}).LoadOpenRounds(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, r := range rounds {
		if r.Key.MonitorID == mon {
			found = r.UnjudgedAtMs == sched(1)
		}
	}
	if !found {
		t.Fatal("the restored round lost its deadline")
	}
}

// A deploy after the missed deadline can't be the reason, also when the run is reported much later.
func TestUnjudgedRunIgnoresLaterDeploys(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newCron(t, sched(0))
	e.exec(t, `INSERT INTO monitor_deploy_links (monitor_id, service) VALUES ($1, 'job')`, mon)
	deadline, look := time.Now().Add(-time.Hour).Truncate(time.Millisecond), time.Now().Truncate(time.Millisecond)
	for version, at := range map[string]time.Time{"before": deadline.Add(-5 * time.Minute), "after": deadline.Add(30 * time.Minute)} {
		e.exec(t, `INSERT INTO deploys (user_id, service, version, deployed_at) VALUES ($1, 'job', $2, $3)`, user, version, at)
	}
	b := batchFor(t, MonitorConfig{UserID: user, FailureThreshold: 1, RecoveryThreshold: 1}, hbLateMiss(mon, deadline.UnixMilli(), look.UnixMilli()))
	if _, err := (&Store{Pool: e.pool}).Commit(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, `SELECT count(*) FROM incidents i JOIN deploys d ON d.id = i.suspected_deploy_id
		WHERE i.monitor_id = $1 AND d.version = 'before'`, mon); n != 1 {
		t.Fatal("the incident doesn't name the deploy before the deadline")
	}
}
