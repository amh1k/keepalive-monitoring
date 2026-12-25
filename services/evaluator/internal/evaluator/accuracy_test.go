package evaluator

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"pgregory.net/rapid"
)

var truthBase = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

// after returns the time n seconds into the demo.
func after(n int) time.Time { return truthBase.Add(time.Duration(n) * time.Second) }

func click(at int, mode string) TruthChange { return TruthChange{At: after(at), Mode: mode} }

// incident opened at a given second; resolved < 0 means still open.
func incident(id string, opened, resolved int) DemoIncident {
	in := DemoIncident{ID: id, OpenedAt: after(opened)}
	if resolved >= 0 {
		in.ResolvedAt = ptr(after(resolved))
	}
	return in
}

// describe turns measurements into "KIND truth observed incident" lines, in seconds.
func describe(ms []Measurement) []string {
	out := []string{}
	for _, m := range ms {
		observed, id := "-", "-"
		if m.ObservedAt != nil {
			observed = fmt.Sprint(m.ObservedAt.Sub(truthBase).Seconds())
		}
		if m.IncidentID != nil {
			id = *m.IncidentID
		}
		out = append(out, fmt.Sprintf("%s %v %s %s", m.Kind, m.TruthAt.Sub(truthBase).Seconds(), observed, id))
	}
	slices.Sort(out)
	return out
}

func checkMeasure(t *testing.T, run DemoRun, wantExcluded int, want ...string) {
	t.Helper()
	ms, excluded := Measure(run)
	got := describe(ms)
	slices.Sort(want)
	if !slices.Equal(got, want) || excluded != wantExcluded {
		t.Fatalf("got %q, %d excluded; want %q, %d excluded", got, excluded, want, wantExcluded)
	}
}

func TestMeasureDetectionAndRecovery(t *testing.T) {
	run := DemoRun{SessionID: "s", MonitorID: "m",
		Changes:   []TruthChange{click(-60, "healthy"), click(0, "down_all"), click(120, "healthy")},
		Incidents: []DemoIncident{incident("a", 40, 150)}}
	checkMeasure(t, run, 0, "DETECTION 0 40 a", "RECOVERY 120 150 a")
	ms, _ := Measure(run)
	if ms[0].SessionID != "s" || ms[0].MonitorID != "m" {
		t.Fatalf("ids missing: %+v", ms[0])
	}

	// Resolved while the target was still down: no recovery to measure.
	run.Incidents = []DemoIncident{incident("a", 40, 100)}
	checkMeasure(t, run, 0, "DETECTION 0 40 a")

	// Resolved only after the next outage began.
	run.Changes = append(run.Changes, click(140, "down_all"))
	run.Incidents = []DemoIncident{incident("a", 40, 150)}
	checkMeasure(t, run, 0, "DETECTION 0 40 a")
}

func TestMeasureJoinsOutages(t *testing.T) {
	checkMeasure(t, DemoRun{
		Changes:   []TruthChange{click(0, "down_all"), click(100, "tls_expired"), click(200, "healthy")},
		Incidents: []DemoIncident{incident("a", 110, 230)},
	}, 0, "DETECTION 0 110 a", "RECOVERY 200 230 a")
}

func TestMeasureMissedNeedsFiveMinutes(t *testing.T) {
	run := DemoRun{JudgedUntil: after(1000), Changes: []TruthChange{click(0, "down_all"), click(300, "healthy")}}
	checkMeasure(t, run, 0, "MISSED_OUTAGE 0 - -")
	run.Changes[1] = click(299, "healthy")
	checkMeasure(t, run, 1)
	// Two joined outages are long enough together.
	run.Changes = []TruthChange{click(0, "down_all"), click(200, "tls_expired"), click(400, "healthy")}
	checkMeasure(t, run, 0, "MISSED_OUTAGE 0 - -")
}

func TestMeasureExcludesShortOutages(t *testing.T) {
	checkMeasure(t, DemoRun{JudgedUntil: after(1000),
		Changes: []TruthChange{click(0, "down_all"), click(20, "healthy")}}, 1)
}

func TestMeasureWaitsForTheEvaluator(t *testing.T) {
	run := DemoRun{Changes: []TruthChange{click(0, "down_all"), click(600, "healthy")}}
	checkMeasure(t, run, 0)
	for _, until := range []int{500, 600, 660} {
		run.JudgedUntil = after(until)
		checkMeasure(t, run, 0)
	}
	run.JudgedUntil = after(661)
	checkMeasure(t, run, 0, "MISSED_OUTAGE 0 - -")

	short := DemoRun{JudgedUntil: after(60), Changes: []TruthChange{click(0, "down_all"), click(20, "healthy")}}
	checkMeasure(t, short, 0) // an incident may still open
}

func TestMeasureIncidentStillOpen(t *testing.T) {
	run := DemoRun{JudgedUntil: after(2000),
		Changes: []TruthChange{click(0, "down_all"), click(100, "healthy"), click(110, "down_all"), click(900, "healthy")},
		// Resolved during the second outage, then a new one opened: its delay would say nothing.
		Incidents: []DemoIncident{incident("a", 40, 200), incident("b", 300, 950)}}
	checkMeasure(t, run, 1, "DETECTION 0 40 a")
	run.Incidents = []DemoIncident{incident("a", 40, -1)}
	checkMeasure(t, run, 1, "DETECTION 0 40 a")

	// A false alert blocks the next outage too.
	checkMeasure(t, DemoRun{JudgedUntil: after(2000),
		Changes:   []TruthChange{click(0, "healthy"), click(100, "down_all"), click(900, "healthy")},
		Incidents: []DemoIncident{incident("a", 50, 950)},
	}, 1, "FALSE_ALERT 0 50 a")
}

func TestMeasureTailReachesIntoTheNextOutage(t *testing.T) {
	changes := []TruthChange{click(0, "down_all"), click(70, "healthy"), click(80, "down_all"), click(900, "healthy")}
	// The first outage has no incident yet, so this one is its detection and blocks the second.
	checkMeasure(t, DemoRun{JudgedUntil: after(2000), Changes: changes,
		Incidents: []DemoIncident{incident("a", 90, 950)}}, 1, "DETECTION 0 90 a")
	// The first outage has its incident: the next one belongs to the second.
	checkMeasure(t, DemoRun{JudgedUntil: after(2000), Changes: changes,
		Incidents: []DemoIncident{incident("a", 40, 78), incident("b", 120, 950)}}, 0,
		"DETECTION 0 40 a", "RECOVERY 70 78 a", "DETECTION 80 120 b", "RECOVERY 900 950 b")
}

func TestMeasureSecondIncidentInOneOutage(t *testing.T) {
	checkMeasure(t, DemoRun{JudgedUntil: after(2000),
		Changes:   []TruthChange{click(0, "down_all"), click(600, "healthy")},
		Incidents: []DemoIncident{incident("a", 40, 100), incident("b", 200, 300), incident("c", 630, 700)},
	}, 0, "DETECTION 0 40 a")
}

func TestMeasureFalseAlert(t *testing.T) {
	checkMeasure(t, DemoRun{
		Changes:   []TruthChange{click(0, "healthy"), click(100, "down_region:fra")},
		Incidents: []DemoIncident{incident("a", 180, -1)},
	}, 0, "FALSE_ALERT 100 180 a")

	run := DemoRun{Changes: []TruthChange{click(0, "down_all"), click(100, "healthy")}}
	run.Incidents = []DemoIncident{incident("a", 145, -1)}
	checkMeasure(t, run, 0, "DETECTION 0 145 a")
	run.Incidents = []DemoIncident{incident("a", 160, -1)}
	checkMeasure(t, run, 0, "DETECTION 0 160 a")
	run.Incidents = []DemoIncident{incident("a", 161, -1)}
	checkMeasure(t, run, 0, "FALSE_ALERT 100 161 a")
}

func TestMeasureHeldBack(t *testing.T) {
	run := DemoRun{JudgedUntil: after(1000),
		Changes:       []TruthChange{click(0, "healthy"), click(100, "flaky:30"), click(400, "healthy")},
		FailedRoundAt: []time.Time{after(200), after(260)}}
	checkMeasure(t, run, 0, "HELD_BACK 100 400 -")

	for _, failed := range [][]time.Time{nil, {after(99), after(400)}} {
		run.FailedRoundAt = failed
		checkMeasure(t, run, 0)
	}

	run.FailedRoundAt = []time.Time{after(200)}
	run.JudgedUntil = after(460)
	checkMeasure(t, run, 0)

	run.JudgedUntil = after(1000)
	run.Incidents = []DemoIncident{incident("a", 220, 300)}
	checkMeasure(t, run, 0, "FALSE_ALERT 100 220 a")
	// From a round of the flaky period that reported after it.
	run.Incidents = []DemoIncident{incident("a", 410, 500)}
	checkMeasure(t, run, 0, "FALSE_ALERT 400 410 a")

	// An outage's incident was still open when the period began.
	checkMeasure(t, DemoRun{JudgedUntil: after(1000),
		Changes:       []TruthChange{click(0, "down_all"), click(100, "down_region:fra"), click(400, "healthy")},
		Incidents:     []DemoIncident{incident("a", 40, 160)},
		FailedRoundAt: []time.Time{after(200)},
	}, 0, "DETECTION 0 40 a", "RECOVERY 100 160 a")

	// The incident of an outage that followed says nothing about the period.
	checkMeasure(t, DemoRun{JudgedUntil: after(1000),
		Changes:       []TruthChange{click(0, "down_region:fra"), click(400, "down_all")},
		Incidents:     []DemoIncident{incident("a", 440, -1)},
		FailedRoundAt: []time.Time{after(200)},
	}, 0, "HELD_BACK 0 400 -", "DETECTION 400 440 a")
}

func TestMeasureOpenPeriod(t *testing.T) {
	run := DemoRun{JudgedUntil: after(5000), Changes: []TruthChange{click(0, "down_all")}}
	checkMeasure(t, run, 0)
	run.Incidents = []DemoIncident{incident("a", 40, -1)}
	checkMeasure(t, run, 0, "DETECTION 0 40 a")

	checkMeasure(t, DemoRun{JudgedUntil: after(5000), Changes: []TruthChange{click(0, "flaky:30")},
		FailedRoundAt: []time.Time{after(200)}}, 0)

	// Blocked by an earlier incident, but not over yet.
	checkMeasure(t, DemoRun{JudgedUntil: after(5000),
		Changes:   []TruthChange{click(0, "down_all"), click(100, "healthy"), click(110, "down_all")},
		Incidents: []DemoIncident{incident("a", 40, -1)}}, 0, "DETECTION 0 40 a")
}

func TestMeasureProperties(t *testing.T) {
	modes := []string{"healthy", "down_all", "tls_expired", "down_region:fra", "flaky:30", "slow:1500"}
	rapid.Check(t, func(t *rapid.T) {
		run := DemoRun{JudgedUntil: after(rapid.IntRange(0, 6000).Draw(t, "judged"))}
		at := 0
		for range rapid.IntRange(1, 10).Draw(t, "clicks") {
			run.Changes = append(run.Changes, click(at, rapid.SampledFrom(modes).Draw(t, "mode")))
			at += rapid.IntRange(5, 500).Draw(t, "gap")
		}
		// At most one incident is open at a time, as the database guarantees.
		from := 0
		for i := range rapid.IntRange(0, 6).Draw(t, "incidents") {
			opened := from + rapid.IntRange(0, 500).Draw(t, "opened")
			resolved := opened + rapid.IntRange(0, 500).Draw(t, "open for")
			run.Incidents = append(run.Incidents, incident(fmt.Sprint(i), opened, resolved))
			from = resolved
		}
		for range rapid.IntRange(0, 5).Draw(t, "failed rounds") {
			run.FailedRoundAt = append(run.FailedRoundAt, after(rapid.IntRange(0, 5000).Draw(t, "failed")))
		}

		ms, excluded := Measure(run)
		judgedAs := map[string]string{}
		perOutage := map[time.Time]string{}
		outages := 0
		for i, c := range run.Changes {
			if isOutage(c.Mode) && (i == 0 || !isOutage(run.Changes[i-1].Mode)) {
				outages++
			}
		}
		for _, m := range ms {
			if m.ObservedAt != nil && m.ObservedAt.Before(m.TruthAt) {
				t.Fatalf("negative delay: %+v", m)
			}
			switch m.Kind {
			case kindDetection, kindFalseAlert:
				if was, ok := judgedAs[*m.IncidentID]; ok {
					t.Fatalf("incident %s is both %s and %s", *m.IncidentID, was, m.Kind)
				}
				judgedAs[*m.IncidentID] = m.Kind
			}
			switch m.Kind {
			case kindDetection, kindMissedOutage:
				if was, ok := perOutage[m.TruthAt]; ok {
					t.Fatalf("outage at %v is both %s and %s", m.TruthAt, was, m.Kind)
				}
				perOutage[m.TruthAt] = m.Kind
			}
		}
		if len(perOutage)+excluded > outages {
			t.Fatalf("%d measured and %d excluded of %d outages", len(perOutage), excluded, outages)
		}
	})
}

func TestExcludedOutagesAreCountedOnce(t *testing.T) {
	c := newExcludedCounter(after(0))
	cutoff := after(0).Add(-accuracyLookBack)
	one := period{after(10), after(20)}
	two := period{after(100), after(110)}
	if n := c.count("s", []period{one}, cutoff); n != 1 {
		t.Fatalf("first pass counted %d", n)
	}
	if n := c.count("s", []period{one, two}, cutoff); n != 1 {
		t.Fatalf("second pass counted %d, want only the new one", n)
	}
	if n := c.count("other", []period{one}, cutoff); n != 1 {
		t.Fatalf("another session counted %d", n)
	}
	if n := c.count("s", []period{{after(-200), after(-100)}}, cutoff); n != 0 {
		t.Fatal("counted an outage the previous leader could judge")
	}
	c.prune(after(20))
	if len(c.seen) != 1 {
		t.Fatalf("%d outages remembered after pruning, want 1", len(c.seen))
	}
	if n := c.count("s", []period{one, two}, after(20)); n != 0 {
		t.Fatalf("counted %d pruned outages again", n)
	}
}

// newDemo adds a chaos session to a new monitor that points at the session's target under base.
func (e *testEnv) newDemo(t *testing.T, base string, start time.Time) (session, monitor, user string) {
	t.Helper()
	ctx := context.Background()
	monitor, user = e.newMonitor(t, 2)
	if err := e.owner.QueryRow(ctx, `INSERT INTO chaos_sessions (user_id, created_at, expires_at)
		VALUES ($1::text::uuid, $2, now() + INTERVAL '1 day') RETURNING id`, user, start).Scan(&session); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx := context.Background()
		_, _ = e.owner.Exec(ctx, `DELETE FROM accuracy_measurements WHERE session_id = $1::text::uuid`, session)
		_, _ = e.owner.Exec(ctx, `DELETE FROM chaos_sessions WHERE id = $1::text::uuid`, session)
	})
	e.exec(t, `UPDATE monitors SET is_demo = true, chaos_session_id = $2::text::uuid, target = $3 WHERE id = $1::text::uuid`,
		monitor, session, base+"/t/"+session)
	return session, monitor, user
}

func (e *testEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.owner.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func TestAccuracyLoopIsIdempotent(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	start := time.Now().Add(-time.Hour).Truncate(time.Second)
	at := func(n int) time.Time { return start.Add(time.Duration(n) * time.Second) }

	// Each demo: an outage that was detected, one city failing for a while, an outage nobody saw.
	setup := func(base string) (session, monitor string) {
		session, monitor, user := e.newDemo(t, base, start)
		for _, c := range []struct {
			at   int
			mode string
		}{{0, "healthy"}, {60, "down_all"}, {180, "healthy"}, {600, "down_region:fra"}, {900, "tls_expired"}, {1500, "healthy"}} {
			e.exec(t, `INSERT INTO chaos_truth (session_id, at, mode) VALUES ($1::text::uuid, $2, $3)`, session, at(c.at), c.mode)
		}
		e.exec(t, `INSERT INTO incidents (monitor_id, user_id, status, first_failure_at, opened_at, resolved_at)
			VALUES ($1::text::uuid, $2::text::uuid, 'RESOLVED', $3, $4, $5)`, monitor, user, at(70), at(100), at(210))
		e.exec(t, `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at,
				verdict, reporting, failures, closed_at, close_reason)
			VALUES ($1::timestamptz, $2::text::uuid, '{fra,iad,sin}', 2, $1, $1::timestamptz + INTERVAL '40 seconds',
				'DEGRADED', 3, 1, $1, 'ALL_REPORTED')`, at(660), monitor)
		e.exec(t, `INSERT INTO monitor_state (monitor_id, verdict, last_round_at) VALUES ($1::text::uuid, 'UP', $2)`, monitor, at(1800))
		return session, monitor
	}
	normal, _ := setup("https://target.test")
	expired, _ := setup("https://expired.target.test")
	deleted, deletedMonitor := setup("https://target.test")
	e.exec(t, `UPDATE monitors SET deleted_at = now() WHERE id = $1::text::uuid`, deletedMonitor)
	paused, pausedMonitor := setup("https://target.test")
	e.exec(t, `UPDATE monitors SET paused_at = now() WHERE id = $1::text::uuid`, pausedMonitor)

	s := e.service(e.consumer("new"))
	counter := newExcludedCounter(start)
	for pass := 1; pass <= 2; pass++ {
		if err := s.recordAccuracy(ctx, counter); err != nil {
			t.Fatal(err)
		}
		for _, session := range []string{normal, expired} {
			for kind, want := range map[string]struct {
				truth int
				delay *int
			}{
				kindDetection:    {60, ptr(40_000)},
				kindRecovery:     {180, ptr(30_000)},
				kindHeldBack:     {600, ptr(300_000)},
				kindMissedOutage: {900, nil},
			} {
				if n := e.count(t, `SELECT count(*) FROM accuracy_measurements WHERE session_id = $1::text::uuid
					AND kind = $2::text::accuracy_kind AND truth_at = $3 AND delay_ms IS NOT DISTINCT FROM $4::int`,
					session, kind, at(want.truth), want.delay); n != 1 {
					t.Fatalf("pass %d: %d matching %s rows, want 1", pass, n, kind)
				}
			}
			if n := e.count(t, `SELECT count(*) FROM accuracy_measurements WHERE session_id = $1::text::uuid`, session); n != 4 {
				t.Fatalf("pass %d: %d rows, want 4", pass, n)
			}
		}
		for name, session := range map[string]string{"deleted": deleted, "paused": paused} {
			if n := e.count(t, `SELECT count(*) FROM accuracy_measurements WHERE session_id = $1::text::uuid`, session); n != 0 {
				t.Fatalf("pass %d: %d rows for the %s monitor", pass, n, name)
			}
		}
	}

	// A second insert of the same measurement reports nothing new.
	runs, err := s.store.LoadDemoRuns(ctx, start.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	i := slices.IndexFunc(runs, func(r DemoRun) bool { return r.SessionID == normal })
	if i < 0 {
		t.Fatal("the normal demo wasn't loaded")
	}
	ms, _ := Measure(runs[i])
	if n, err := s.store.InsertMeasurements(ctx, ms); err != nil || n != 0 || len(ms) != 4 {
		t.Fatalf("%d of %d inserted again, %v", n, len(ms), err)
	}
}

func TestAccuracyLoopRunsWhileLeading(t *testing.T) {
	e := newEnv(t)
	start := time.Now().Add(-10 * time.Minute).Truncate(time.Second)
	session, monitor, user := e.newDemo(t, "https://target.test", start)
	e.exec(t, `INSERT INTO chaos_truth (session_id, at, mode) VALUES ($1::text::uuid, $2, 'down_all')`, session, start)
	e.exec(t, `INSERT INTO incidents (monitor_id, user_id, first_failure_at, opened_at)
		VALUES ($1::text::uuid, $2::text::uuid, $3::timestamptz, $3::timestamptz + INTERVAL '40 seconds')`, monitor, user, start)
	s := e.service(e.consumer("new"))
	s.cfg.AccuracyEvery = 50 * time.Millisecond
	lead(t, s)
	waitFor(t, "the detection recorded", func() bool {
		return e.count(t, `SELECT count(*) FROM accuracy_measurements WHERE session_id = $1::text::uuid AND kind = 'DETECTION'`, session) == 1
	})
}
