package dbschema

import (
	"context"
	"math"
	"sort"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

// documentedTimeSeries is docs/DATABASE.md sections 4.4 and 6 as TimescaleDB settings. Every
// TimescaleDB policy and job in the database must be listed here, and nothing else may exist: a
// retention policy added by mistake deletes data.
var documentedTimeSeries = map[string]string{
	"check_results chunk_interval": "1 day",
	"rounds chunk_interval":        "1 day",

	"check_results compress_after": "3 days",
	"rounds compress_after":        "3 days",

	"check_results drop_after": "30 days",
	"rounds drop_after":        "30 days",
	"latency_1m drop_after":    "30 days",
	"latency_1h drop_after":    "1 year",
	"uptime_1h drop_after":     "1 year",

	"latency_1m start_offset": "1 day", // must reach past the evaluator's 20-hour backfill threshold
	"latency_1m end_offset":   "1 minute",
	"latency_1m every":        "1 minute",
	"latency_1h start_offset": "3 days",
	"latency_1h end_offset":   "1 hour",
	"latency_1h every":        "15 minutes",
	"uptime_1h start_offset":  "3 days",
	"uptime_1h end_offset":    "1 hour",
	"uptime_1h every":         "5 minutes",

	"latency_1m materialized_only": "true",
	"latency_1h materialized_only": "true",
	"uptime_1h materialized_only":  "false", // status pages show the current hour too

	"ka_cagg_backfill every": "5 minutes",
	"ka_housekeeping every":  "10 minutes",
}

func TestTimeSeriesSettingsMatchTheDocs(t *testing.T) {
	pool := dbtest.Pool(t)
	ctx := context.Background()
	rows, err := pool.Query(ctx, `
		SELECT hypertable_name || ' chunk_interval', time_interval::text
		FROM timescaledb_information.dimensions WHERE hypertable_schema = 'public'
		UNION ALL
		SELECT coalesce(j.hypertable_name, j.proc_name) || ' ' || c.key, c.value::interval::text
		FROM timescaledb_information.jobs j CROSS JOIN LATERAL jsonb_each_text(j.config) c
		WHERE j.job_id >= 1000 AND c.key IN ('compress_after', 'drop_after', 'start_offset', 'end_offset')
		UNION ALL
		SELECT coalesce(j.hypertable_name, j.proc_name) || ' every', j.schedule_interval::text
		FROM timescaledb_information.jobs j
		WHERE j.job_id >= 1000 AND (j.proc_name = 'policy_refresh_continuous_aggregate' OR j.proc_schema = 'public')
		UNION ALL
		SELECT view_name || ' materialized_only', materialized_only::text
		FROM timescaledb_information.continuous_aggregates WHERE view_schema = 'public'`)
	if err != nil {
		t.Fatal(err)
	}
	actual := map[string]string{}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			t.Fatal(err)
		}
		actual[key] = value
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}

	var problems []string
	for key, want := range documentedTimeSeries {
		if want != "true" && want != "false" { // write intervals the way Postgres prints them
			if err := pool.QueryRow(ctx, `SELECT $1::interval::text`, want).Scan(&want); err != nil {
				t.Fatal(err)
			}
		}
		got, ok := actual[key]
		switch {
		case !ok:
			problems = append(problems, key+": documented but not set")
		case got != want:
			problems = append(problems, key+": is "+got+", documented "+want)
		}
	}
	for key, got := range actual {
		if _, ok := documentedTimeSeries[key]; !ok {
			problems = append(problems, key+": set to "+got+" but not documented")
		}
	}
	sort.Strings(problems)
	for _, p := range problems {
		t.Error(p)
	}

	// Results that reach the evaluator late are covered either by the refresh window or by the
	// backfill queue (more than 20 hours old, DATABASE.md 5.2). A gap between the two would leave
	// some late results out of the charts forever.
	var covered bool
	if err := pool.QueryRow(ctx, `
		SELECT (config ->> 'start_offset')::interval >= INTERVAL '20 hours'
		FROM timescaledb_information.jobs
		WHERE proc_name = 'policy_refresh_continuous_aggregate' AND hypertable_name = 'latency_1m'`).Scan(&covered); err != nil {
		t.Fatal(err)
	}
	if !covered {
		t.Error("latency_1m's refresh window is shorter than the 20-hour backfill threshold")
	}
}

// Results that arrive two days late (the evaluator was down) are outside the roll-ups' refresh
// window. The evaluator queues their range, and ka_cagg_backfill puts them into every roll-up.
// This test commits its rows (refreshes can't run inside a transaction) and removes them after.
func TestLateResultsReachTheChartsThroughTheBackfill(t *testing.T) {
	pool := dbtest.Pool(t)
	ctx := context.Background()
	at := time.Now().UTC().Add(-48 * time.Hour).Truncate(time.Hour).Add(10 * time.Minute)

	setup, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	a := newAccount(t, ctx, setup)
	asRole(t, ctx, setup, "ka_evaluator_svc") // the evaluator's own statements (DATABASE.md 5.2)
	mustExec(t, ctx, setup, `
		INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, total_ms)
		VALUES ($1, $2, 'fra', 'PROBE', 'aws:eu-central-1', $1, now(), true, 250)`, at, a.monitor)
	mustExec(t, ctx, setup, `
		INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
		VALUES ($1, $2, '{fra,iad,sin}', 2, $1, 'UP', 3, 0, now(), 'ALL_REPORTED')`, at, a.monitor)
	mustExec(t, ctx, setup, `INSERT INTO cagg_backfill (from_at, to_at) SELECT $1, $2 WHERE $1 < now() - INTERVAL '20 hours'`,
		at, at.Add(time.Second))
	if err := setup.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, sql := range []string{
			`DELETE FROM check_results WHERE monitor_id = $1`, // no foreign key: deleting the user doesn't remove them
			`DELETE FROM rounds WHERE monitor_id = $1`,
			`DELETE FROM users WHERE id = (SELECT user_id FROM monitors WHERE id = $1)`,
		} {
			if _, err := pool.Exec(ctx, sql, a.monitor); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		}
		// Refresh the range again so the roll-ups drop the deleted rows.
		if _, err := pool.Exec(ctx, `INSERT INTO cagg_backfill (from_at, to_at) VALUES ($1, $2)`, at, at.Add(time.Second)); err != nil {
			t.Errorf("cleanup: %v", err)
		}
		if _, err := pool.Exec(ctx, `CALL ka_cagg_backfill(0, NULL)`); err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})

	latency := func(view string) (rows int, checks int64, p50 float64) {
		t.Helper()
		err := pool.QueryRow(ctx, `SELECT count(*), coalesce(sum(checks), 0), coalesce(max(approx_percentile(0.5, latency)), 0)
		                           FROM `+view+` WHERE monitor_id = $1`, a.monitor).Scan(&rows, &checks, &p50)
		if err != nil {
			t.Fatalf("%s: %v", view, err)
		}
		return rows, checks, p50
	}
	for _, view := range []string{"latency_1m", "latency_1h"} {
		if n, _, _ := latency(view); n != 0 {
			t.Fatalf("%s already has the late result before the backfill; the test proves nothing", view)
		}
	}

	if _, err := pool.Exec(ctx, `CALL ka_cagg_backfill(0, NULL)`); err != nil {
		t.Fatalf("backfill: %v", err)
	}

	for _, view := range []string{"latency_1m", "latency_1h"} {
		n, checks, p50 := latency(view)
		if n != 1 || checks != 1 || math.Abs(p50-250) > 250*0.05 {
			t.Errorf("%s: %d row(s), %d check(s), p50 %.1f ms; want 1 row, 1 check, p50 ≈ 250 ms", view, n, checks, p50)
		}
	}
	var up int64
	if err := pool.QueryRow(ctx, `SELECT coalesce(sum(up), 0) FROM uptime_1h WHERE monitor_id = $1`, a.monitor).Scan(&up); err != nil {
		t.Fatal(err)
	}
	if up != 1 {
		t.Errorf("uptime_1h counts %d UP round(s), want 1", up)
	}
	var queued int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM cagg_backfill WHERE from_at <= $1 AND to_at > $1`, at).Scan(&queued); err != nil {
		t.Fatal(err)
	}
	if queued != 0 {
		t.Errorf("the range is still queued after the backfill ran")
	}
}

// A range committed while the backfill runs must survive the run. Ids are handed out at insert,
// not at commit, so a slow transaction (two evaluators during a leader overlap) can commit a lower
// id after the job has read the queue. The job is paused inside its first refresh, by holding a
// lock on latency_1m's table, while such a transaction commits.
func TestBackfillKeepsRangesCommittedWhileItRuns(t *testing.T) {
	pool := dbtest.Pool(t)
	ctx := context.Background()
	at := time.Now().UTC().Add(-50 * time.Hour).Truncate(time.Hour).Add(10 * time.Minute)
	const queue = `INSERT INTO cagg_backfill (from_at, to_at) VALUES ($1, $2) RETURNING id`

	// A late result in the range, so the refresh has work to do: TimescaleDB skips a range that
	// hasn't changed, without touching (or waiting for) the roll-up's table.
	var monitor string
	if err := pool.QueryRow(ctx, `
		INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, total_ms)
		VALUES ($1, gen_random_uuid(), 'fra', 'PROBE', 'aws:eu-central-1', $1, now(), true, 250) RETURNING monitor_id`,
		at).Scan(&monitor); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		// Remove the result, then refresh the range again so the roll-ups drop it.
		if _, err := pool.Exec(ctx, `DELETE FROM check_results WHERE monitor_id = $1`, monitor); err != nil {
			t.Errorf("cleanup: %v", err)
		}
		if _, err := pool.Exec(ctx, `INSERT INTO cagg_backfill (from_at, to_at) VALUES ($1, $2)`, at, at.Add(time.Second)); err != nil {
			t.Errorf("cleanup: %v", err)
		}
		if _, err := pool.Exec(ctx, `CALL ka_cagg_backfill(0, NULL)`); err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})

	slow, err := pool.Begin(ctx) // inserts first, commits last
	if err != nil {
		t.Fatal(err)
	}
	defer slow.Rollback(ctx) //nolint:errcheck // no-op once committed
	var slowID, fastID int64
	if err := slow.QueryRow(ctx, queue, at, at.Add(time.Second)).Scan(&slowID); err != nil {
		t.Fatal(err)
	}
	if err := pool.QueryRow(ctx, queue, at, at.Add(time.Second)).Scan(&fastID); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if _, err := pool.Exec(ctx, `DELETE FROM cagg_backfill WHERE id IN ($1, $2)`, slowID, fastID); err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})
	if slowID >= fastID {
		t.Fatalf("ids %d, %d: the slow transaction needs the lower id, or the test proves nothing", slowID, fastID)
	}

	pause, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer pause.Rollback(ctx) //nolint:errcheck // no-op once committed
	var table string
	if err := pause.QueryRow(ctx, `
		SELECT format('%I.%I', materialization_hypertable_schema, materialization_hypertable_name)
		FROM timescaledb_information.continuous_aggregates WHERE view_name = 'latency_1m'`).Scan(&table); err != nil {
		t.Fatal(err)
	}
	if _, err := pause.Exec(ctx, `LOCK TABLE `+table+` IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}

	job, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer job.Release()
	var jobPID int
	if err := job.QueryRow(ctx, `SELECT pg_backend_pid()`).Scan(&jobPID); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := job.Exec(ctx, `CALL ka_cagg_backfill(0, NULL)`)
		done <- err
	}()

	// The job has read the queue (only fastID is committed) and now waits for the lock.
	for deadline := time.Now().Add(10 * time.Second); ; {
		var waiting bool
		if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pid = $1 AND wait_event_type = 'Lock')`,
			jobPID).Scan(&waiting); err != nil {
			t.Fatal(err)
		}
		if waiting {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the backfill never waited for the lock on latency_1m")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := slow.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := pause.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("backfill: %v", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the backfill did not finish")
	}

	queued := func(id int64) bool {
		t.Helper()
		var n int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM cagg_backfill WHERE id = $1`, id).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n == 1
	}
	if queued(fastID) {
		t.Error("the range the backfill read is still queued")
	}
	if !queued(slowID) {
		t.Fatal("the range committed while the backfill ran was deleted without being refreshed")
	}
	if _, err := pool.Exec(ctx, `CALL ka_cagg_backfill(0, NULL)`); err != nil {
		t.Fatalf("second backfill: %v", err)
	}
	if queued(slowID) {
		t.Error("the next backfill run did not take the range")
	}
}
