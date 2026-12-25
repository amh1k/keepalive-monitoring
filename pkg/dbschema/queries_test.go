package dbschema

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

// These tests run the statements of docs/DATABASE.md section 5 as the service that runs them, using
// that service's own login. They prove three things at once: the documented SQL is valid, the
// service's permissions are enough for it, and the statements do what the spec says.

// The evaluator's batch transaction (section 5.2), replayed as after a crash before XACK: the
// second run must change nothing. Alerts go only to enabled channels whose rule includes DOWN.
func TestEvaluatorBatchIsSafeToReplay(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		m := newMonitor(t, ctx, tx, w.A.user) // fresh monitor, no incident yet
		// Three notification rules: an enabled channel with DOWN (should alert), a disabled channel
		// (shouldn't), and a channel whose rule only covers RECOVERED (shouldn't).
		disabled := insertID(t, ctx, tx, `INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id, enabled)
		                                  VALUES ($1, 'SLACK', 'off', '\x00', 1, false) RETURNING id`, w.A.user)
		recoveredOnly := insertID(t, ctx, tx, `INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id)
		                                       VALUES ($1, 'EMAIL', 'mail', '\x00', 1) RETURNING id`, w.A.user)
		mustExec(t, ctx, tx, `INSERT INTO notification_policies (monitor_id, channel_id, user_id, events) VALUES
		                      ($1, $2, $5, '{DOWN,RECOVERED}'), ($1, $3, $5, '{DOWN,RECOVERED}'), ($1, $4, $5, '{RECOVERED}')`,
			m, w.A.channel, disabled, recoveredOnly, w.A.user)

		asRole(t, ctx, tx, "ka_evaluator_svc")
		scheduled := time.Now().UTC().Truncate(time.Second).Add(-time.Minute)
		batch := func() (openedIncident bool, closedRounds int64) {
			for _, region := range []string{"fra", "iad", "sin"} {
				mustExec(t, ctx, tx, `
					INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
					VALUES ($1::timestamptz, $2, $3::text, 'PROBE', 'aws:' || $3::text, $1, $1 + INTERVAL '1 second', false, 'TCP_TIMEOUT')
					ON CONFLICT (monitor_id, scheduled_at, region) DO NOTHING`, scheduled, m, region)
			}
			mustExec(t, ctx, tx, `
				INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, dispatched_at, deadline_at)
				VALUES ($1::timestamptz, $2, '{fra,iad,sin}', 2, $1, $1 + INTERVAL '40 seconds')
				ON CONFLICT (monitor_id, scheduled_at) DO NOTHING`, scheduled, m)
			tag, err := tx.Exec(ctx, `
				UPDATE rounds SET verdict = 'DOWN', reporting = 3, failures = 3, closed_at = now(), close_reason = 'ALL_REPORTED'
				WHERE monitor_id = $1 AND scheduled_at = $2 AND closed_at IS NULL`, m, scheduled)
			if err != nil {
				t.Fatalf("close round: %v", err)
			}
			mustExec(t, ctx, tx, `
				INSERT INTO cagg_backfill (from_at, to_at) SELECT $1, $2 WHERE $1 < now() - INTERVAL '20 hours'`,
				scheduled, scheduled.Add(time.Second))
			mustExec(t, ctx, tx, `
				INSERT INTO monitor_state (monitor_id, verdict, verdict_since, consecutive_down, consecutive_up, last_round_at, region_status)
				VALUES ($1, 'DOWN', now(), 1, 0, $2, '{}')
				ON CONFLICT (monitor_id) DO UPDATE SET verdict = EXCLUDED.verdict, consecutive_down = EXCLUDED.consecutive_down,
				  consecutive_up = EXCLUDED.consecutive_up, last_round_at = EXCLUDED.last_round_at,
				  region_status = EXCLUDED.region_status`, m, scheduled)

			var incident string
			err = tx.QueryRow(ctx, `
				INSERT INTO incidents (monitor_id, user_id, first_failure_at, error_class, failing_regions, summary)
				VALUES ($1, $2, $3, 'TCP_TIMEOUT', '{fra,iad,sin}', 'Connection timed out in 3 of 3 regions')
				ON CONFLICT (monitor_id) WHERE status <> 'RESOLVED' DO NOTHING
				RETURNING id`, m, w.A.user, scheduled).Scan(&incident)
			if noRows(err) {
				return false, tag.RowsAffected()
			}
			if err != nil {
				t.Fatalf("open incident: %v", err)
			}
			mustExec(t, ctx, tx, `INSERT INTO incident_events (incident_id, kind, data) VALUES ($1, 'OPENED', '{}')`, incident)
			mustExec(t, ctx, tx, `
				INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload, next_attempt_at)
				SELECT 'inc:' || $1::uuid || ':DOWN:0:' || p.channel_id, p.user_id, p.channel_id, $1::uuid, 'DOWN', $2,
				       now() + make_interval(mins => p.escalate_after_minutes)
				FROM notification_policies p
				JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
				WHERE p.monitor_id = $3 AND 'DOWN' = ANY (p.events)
				ON CONFLICT (idempotency_key) DO NOTHING`, incident, `{"summary":"down"}`, m)
			return true, tag.RowsAffected()
		}

		if opened, closed := batch(); !opened || closed != 1 {
			t.Fatalf("first run: opened incident %v, closed %d round(s); want true, 1", opened, closed)
		}
		if opened, closed := batch(); opened || closed != 0 {
			t.Errorf("replay: opened incident %v, closed %d round(s); want false, 0", opened, closed)
		}

		checks := []struct {
			what string
			sql  string
			want int
		}{
			{"check results", `SELECT count(*) FROM check_results WHERE monitor_id = $1`, 3},
			{"closed DOWN rounds", `SELECT count(*) FROM rounds WHERE monitor_id = $1 AND verdict = 'DOWN' AND closed_at IS NOT NULL`, 1},
			{"unresolved incidents", `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND status <> 'RESOLVED'`, 1},
			{"OPENED timeline events", `SELECT count(*) FROM incident_events e JOIN incidents i ON i.id = e.incident_id
			                            WHERE i.monitor_id = $1 AND e.kind = 'OPENED'`, 1},
			{"alerts queued", `SELECT count(*) FROM outbox o JOIN incidents i ON i.id = o.incident_id WHERE i.monitor_id = $1`, 1},
			{"alerts queued for the enabled DOWN channel", `SELECT count(*) FROM outbox o JOIN incidents i ON i.id = o.incident_id
			                                                WHERE i.monitor_id = $1 AND o.channel_id = $2`, 1},
		}
		for _, c := range checks {
			args := []any{m}
			if c.what == "alerts queued for the enabled DOWN channel" {
				args = append(args, w.A.channel)
			}
			if got := count(t, ctx, tx, c.sql, args...); got != c.want {
				t.Errorf("%s = %d, want %d", c.what, got, c.want)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Results older than 20 hours queue their range for the roll-up backfill; recent ones don't.
func TestEvaluatorQueuesBackfillOnlyForOldResults(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		asRole(t, ctx, tx, "ka_evaluator_svc")
		const queue = `INSERT INTO cagg_backfill (from_at, to_at) SELECT $1, $2 WHERE $1 < now() - INTERVAL '20 hours'`
		before := count(t, ctx, tx, `SELECT count(*) FROM cagg_backfill`)
		recent, old := time.Now().Add(-time.Hour), time.Now().Add(-48*time.Hour)
		mustExec(t, ctx, tx, queue, recent, recent.Add(time.Second))
		if got := count(t, ctx, tx, `SELECT count(*) FROM cagg_backfill`); got != before {
			t.Errorf("a 1-hour-old batch queued a backfill")
		}
		mustExec(t, ctx, tx, queue, old, old.Add(time.Second))
		if got := count(t, ctx, tx, `SELECT count(*) FROM cagg_backfill`); got != before+1 {
			t.Errorf("a 2-day-old batch didn't queue a backfill")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// After a failover the new evaluator rebuilds every open round from Postgres (section 5.3),
// however old, with its metadata and the votes already stored; closed rounds are not returned.
func TestEvaluatorRebuildsOpenRounds(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		asRole(t, ctx, tx, "ka_evaluator_svc")
		open := time.Now().UTC().Truncate(time.Second).Add(-36 * time.Hour) // far past its deadline
		closed := open.Add(time.Minute)
		mustExec(t, ctx, tx, `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at)
		                      VALUES ($1::timestamptz, $2, '{fra,iad,sin}', 2, $1 + INTERVAL '40 seconds'),
		                             ($3::timestamptz, $2, '{fra,iad,sin}', 2, $3 + INTERVAL '40 seconds')`, open, w.A.monitor, closed)
		mustExec(t, ctx, tx, `UPDATE rounds SET verdict = 'UP', reporting = 3, failures = 0, closed_at = now(), close_reason = 'ALL_REPORTED'
		                      WHERE monitor_id = $1 AND scheduled_at = $2`, w.A.monitor, closed)
		mustExec(t, ctx, tx, `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok)
		                      VALUES ($1, $2, 'fra', 'PROBE', 'aws:eu-central-1', $1, $1, true)`, open, w.A.monitor)

		rows, err := tx.Query(ctx, `
			SELECT r.monitor_id, r.scheduled_at, r.expected_regions, r.quorum, r.deadline_at,
			       c.region, c.ok, c.received_at, c.late, c.probe_unhealthy
			FROM rounds r
			LEFT JOIN check_results c ON c.monitor_id = r.monitor_id AND c.scheduled_at = r.scheduled_at
			WHERE r.closed_at IS NULL`)
		if err != nil {
			t.Fatalf("rebuild query: %v", err)
		}
		type vote struct {
			scheduled time.Time
			region    *string
		}
		var mine []vote
		for rows.Next() {
			var monitorID string
			var v vote
			var expected []string
			var quorum int16
			var deadline time.Time
			var ok, late, unhealthy *bool
			var received *time.Time
			if err := rows.Scan(&monitorID, &v.scheduled, &expected, &quorum, &deadline, &v.region, &ok, &received, &late, &unhealthy); err != nil {
				t.Fatal(err)
			}
			if monitorID == w.A.monitor {
				mine = append(mine, v)
			}
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		if len(mine) != 1 || !mine[0].scheduled.Equal(open) || mine[0].region == nil || *mine[0].region != "fra" {
			t.Errorf("rebuilt votes = %+v; want exactly the open round's fra vote", mine)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Reminders (section 5.4) start only after the previous message to that channel has gone out and
// the re-notify interval has passed, and stop once the incident is acknowledged.
func TestReminderSweep(t *testing.T) {
	const sweep = `
		SELECT i.id, p.channel_id, p.renotify_minutes
		FROM incidents i
		JOIN notification_policies p ON p.monitor_id = i.monitor_id AND p.renotify_minutes IS NOT NULL
		                            AND 'DOWN' = ANY (p.events)
		JOIN notification_channels c ON c.id = p.channel_id AND c.enabled
		JOIN LATERAL (SELECT o.status, o.delivered_at, o.next_attempt_at
		              FROM outbox o
		              WHERE o.incident_id = i.id AND o.channel_id = p.channel_id
		              ORDER BY o.created_at DESC LIMIT 1) last ON true
		WHERE i.status = 'OPEN'
		  AND last.status IN ('DELIVERED', 'FAILED')
		  AND coalesce(last.delivered_at, last.next_attempt_at) <= now() - make_interval(mins => p.renotify_minutes)`
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		mustExec(t, ctx, tx, `INSERT INTO notification_policies (monitor_id, channel_id, user_id, renotify_minutes)
		                      VALUES ($1, $2, $3, 60)`, w.A.monitor, w.A.channel, w.A.user)
		alert := insertID(t, ctx, tx, `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload)
		                               VALUES ('first', $1, $2, $3, 'DOWN', '{}') RETURNING id`, w.A.user, w.A.channel, w.A.incident)
		due := func() bool {
			t.Helper()
			asRole(t, ctx, tx, "ka_evaluator_svc")
			defer asRole(t, ctx, tx, "postgres")
			rows, err := tx.Query(ctx, sweep)
			if err != nil {
				t.Fatalf("sweep: %v", err)
			}
			defer rows.Close()
			for rows.Next() {
				var incident, channel string
				var minutes int
				if err := rows.Scan(&incident, &channel, &minutes); err != nil {
					t.Fatal(err)
				}
				if incident == w.A.incident && channel == w.A.channel {
					return true
				}
			}
			return false
		}

		if due() {
			t.Error("reminder due while the first alert is still pending")
		}
		mustExec(t, ctx, tx, `UPDATE outbox SET status = 'DELIVERED', delivered_at = now() - INTERVAL '30 minutes' WHERE id = $1`, alert)
		if due() {
			t.Error("reminder due 30 minutes after the first alert; interval is 60")
		}
		mustExec(t, ctx, tx, `UPDATE outbox SET delivered_at = now() - INTERVAL '61 minutes' WHERE id = $1`, alert)
		if !due() {
			t.Error("no reminder 61 minutes after the first alert")
		}
		mustExec(t, ctx, tx, `UPDATE incidents SET status = 'ACKNOWLEDGED', acknowledged_at = now() WHERE id = $1`, w.A.incident)
		if due() {
			t.Error("reminder due for an acknowledged incident")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// The notifier's claim (section 5.5) takes only due rows, holds them with a lease, and two
// notifiers claiming at the same time never get the same alert (SKIP LOCKED).
func TestNotifiersNeverClaimTheSameAlert(t *testing.T) {
	const claim = `
		WITH due AS (
		  SELECT id FROM outbox
		  WHERE status IN ('PENDING', 'SENDING') AND next_attempt_at <= now()
		  ORDER BY next_attempt_at
		  LIMIT 20
		  FOR UPDATE SKIP LOCKED
		)
		UPDATE outbox o
		SET status = 'SENDING', attempts = o.attempts + 1,
		    next_attempt_at = now() + INTERVAL '60 seconds', claimed_by = $1
		FROM due WHERE o.id = due.id
		RETURNING o.*`
	pool := dbtest.Pool(t)
	ctx := context.Background()

	// Committed setup: two transactions must see the rows. Cleaned up by deleting the user.
	setup, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	a := newAccount(t, ctx, setup)
	mustExec(t, ctx, setup, `INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, next_attempt_at)
	                         SELECT gen_random_uuid()::text, $1, $2, 'TEST', '{}', now() - INTERVAL '1 minute'
	                         FROM generate_series(1, 25)`, a.user, a.channel)
	mustExec(t, ctx, setup, `INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, next_attempt_at)
	                         VALUES (gen_random_uuid()::text, $1, $2, 'TEST', '{}', now() + INTERVAL '1 hour')`, a.user, a.channel)
	if err := setup.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _, _ = pool.Exec(ctx, `DELETE FROM users WHERE id = $1`, a.user) })
	rows, err := pool.Query(ctx, `SELECT * FROM outbox WHERE user_id = $1 AND next_attempt_at <= now()`, a.user)
	if err != nil {
		t.Fatal(err)
	}
	mine := idsOf(t, rows)
	if len(mine) != 25 {
		t.Fatalf("setup: %d due alerts, want 25", len(mine))
	}

	claimAs := func(tx pgx.Tx, name string) []string {
		asRole(t, ctx, tx, "ka_notifier_svc")
		rows, err := tx.Query(ctx, claim, name)
		if err != nil {
			t.Fatalf("%s claim: %v", name, err)
		}
		return idsOf(t, rows)
	}
	first, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = first.Rollback(ctx) }()
	second, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = second.Rollback(ctx) }()

	byFirst := claimAs(first, "notifier-1")   // holds its rows locked until rollback
	bySecond := claimAs(second, "notifier-2") // must skip them, not wait or take them

	claimedBy := map[string]int{}
	for _, id := range byFirst {
		claimedBy[id]++
	}
	for _, id := range bySecond {
		claimedBy[id]++
	}
	for _, id := range mine {
		switch claimedBy[id] {
		case 0:
			t.Errorf("due alert %s was claimed by neither notifier", id)
		case 1:
		default:
			t.Errorf("alert %s was claimed by both notifiers", id)
		}
	}
	if len(byFirst) != 20 {
		t.Errorf("first claim took %d rows, want the limit of 20", len(byFirst))
	}
	if len(bySecond) > 20 {
		t.Errorf("second claim took %d rows, more than the limit of 20", len(bySecond))
	}
	if again := claimAs(first, "notifier-1"); len(again) != 0 {
		t.Errorf("rows under a fresh lease were claimed again: %d", len(again))
	}
}

// A cron job ping recorded in Postgres always reaches the evaluator, even if Redis loses the
// stream entry (spec 6.5.1 and DATABASE.md 5.7). Each step runs as the service that does it.
func TestCronJobPingIsNeverLost(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		job := insertID(t, ctx, tx, `INSERT INTO monitors (user_id, type, name, regions) VALUES ($1, 'HEARTBEAT', 'nightly', '{}')
		                             RETURNING id`, w.A.user)
		mustExec(t, ctx, tx, `INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s)
		                      VALUES ($1, sha256('secret-token'::bytea), 'hb_secr', 86400)`, job)
		// The scheduler's poll: the ping time of this job if it is waiting to be published.
		unpublished := func() (time.Time, bool) {
			t.Helper()
			rows, err := tx.Query(ctx, `
				SELECT monitor_id, last_ping_at, last_ping_ok, last_run_ms
				FROM heartbeats
				WHERE last_ping_at > coalesce(published_ping_at, '-infinity')`)
			if err != nil {
				t.Fatalf("poll: %v", err)
			}
			defer rows.Close()
			for rows.Next() {
				var monitorID string
				var at time.Time
				var ok *bool
				var runMS *int32
				if err := rows.Scan(&monitorID, &at, &ok, &runMS); err != nil {
					t.Fatal(err)
				}
				if monitorID == job {
					return at, true
				}
			}
			return time.Time{}, false
		}
		const publish = `UPDATE heartbeats SET published_ping_at = $2 WHERE monitor_id = $1`

		asRole(t, ctx, tx, "ka_api_svc") // 1. the job pings /hb/<token>
		ping := func(ok bool) {
			t.Helper()
			var pinged string
			if err := tx.QueryRow(ctx, `
				UPDATE heartbeats
				SET failed_ping_at = CASE WHEN NOT last_ping_ok AND last_ping_at > coalesce(processed_ping_at, '-infinity')
				                          THEN last_ping_at ELSE failed_ping_at END,
				    failed_run_ms  = CASE WHEN NOT last_ping_ok AND last_ping_at > coalesce(processed_ping_at, '-infinity')
				                          THEN last_run_ms ELSE failed_run_ms END,
				    last_ping_at = greatest(date_trunc('milliseconds', now()), last_ping_at + INTERVAL '1 millisecond'),
				    last_ping_ok = $2,
				    last_run_ms  = CASE WHEN last_start_at IS NOT NULL
				                        THEN (extract(epoch FROM now() - last_start_at) * 1000)::integer END
				WHERE token_hash = sha256($1::bytea)
				RETURNING monitor_id`, []byte("secret-token"), ok).Scan(&pinged); err != nil || pinged != job {
				t.Fatalf("ping: got %q, %v", pinged, err)
			}
		}
		ping(true)

		asRole(t, ctx, tx, "ka_scheduler_svc") // 2. the scheduler publishes it to the stream
		pingAt, waiting := unpublished()
		if !waiting {
			t.Fatal("the scheduler doesn't see the new ping")
		}
		mustExec(t, ctx, tx, publish, job, pingAt)
		if _, waiting := unpublished(); waiting {
			t.Fatal("ping still unpublished after publishing")
		}

		const rewind = `UPDATE heartbeats SET published_ping_at = processed_ping_at
		                WHERE published_ping_at > coalesce(processed_ping_at, '-infinity')`
		mustExec(t, ctx, tx, rewind) // 3. Redis restarted before the evaluator processed it
		if _, waiting := unpublished(); !waiting {
			t.Fatal("after a Redis restart the unprocessed ping isn't republished")
		}
		mustExec(t, ctx, tx, publish, job, pingAt)

		// 4. the evaluator commits the ping's result. It knows the ping time only from the stream
		// entry, in milliseconds (ResultEntry.result.scheduled_at_ms), so the API must store ping
		// times at millisecond precision for this to equal last_ping_at exactly.
		asRole(t, ctx, tx, "ka_evaluator_svc")
		fromStream := time.UnixMilli(pingAt.UnixMilli())
		mustExec(t, ctx, tx, `UPDATE heartbeats SET processed_ping_at = greatest(processed_ping_at, $2)
		                      WHERE monitor_id = $1`, job, fromStream)

		asRole(t, ctx, tx, "ka_scheduler_svc") // 5. another Redis restart: nothing left to republish
		mustExec(t, ctx, tx, rewind)
		if _, waiting := unpublished(); waiting {
			t.Error("a processed ping was republished")
		}

		// 6. a failure, then a success before anything was published. now() stands still in a
		// transaction, so all three pings share one millisecond.
		asRole(t, ctx, tx, "ka_api_svc")
		ping(false)
		ping(true)
		var failedAt, lastAt time.Time
		if err := tx.QueryRow(ctx, `SELECT failed_ping_at, last_ping_at FROM heartbeats WHERE monitor_id = $1`, job).
			Scan(&failedAt, &lastAt); err != nil {
			t.Fatal(err)
		}
		if !failedAt.Equal(pingAt.Add(time.Millisecond)) || !lastAt.Equal(pingAt.Add(2*time.Millisecond)) {
			t.Errorf("failure at %v, success at %v; the ping before was at %v", failedAt, lastAt, pingAt)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// An incident goes OPEN → ACKNOWLEDGED (API) → RESOLVED (evaluator). Resolving works from
// ACKNOWLEDGED too, and a late acknowledgement can't reopen a resolved incident.
func TestIncidentLifecycleAcrossServices(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		const ack = `UPDATE incidents SET status = 'ACKNOWLEDGED', acknowledged_at = now(), acknowledged_by = $2
		             WHERE id = $1 AND status = 'OPEN'`
		const resolve = `UPDATE incidents SET status = 'RESOLVED', resolved_at = now()
		                 WHERE id = $1 AND status IN ('OPEN', 'ACKNOWLEDGED')`
		affected := func(login, sql string, args ...any) int64 {
			t.Helper()
			asRole(t, ctx, tx, login)
			tag, err := tx.Exec(ctx, sql, args...)
			if err != nil {
				t.Fatalf("%s: %v", login, err)
			}
			return tag.RowsAffected()
		}
		if n := affected("ka_api_svc", ack, w.A.incident, w.A.user); n != 1 {
			t.Errorf("acknowledge an open incident: %d rows, want 1", n)
		}
		if n := affected("ka_evaluator_svc", resolve, w.A.incident); n != 1 {
			t.Errorf("resolve an acknowledged incident: %d rows, want 1", n)
		}
		if n := affected("ka_api_svc", ack, w.A.incident, w.A.user); n != 0 {
			t.Errorf("acknowledge a resolved incident: %d rows, want 0", n)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// The other documented statements (sections 5.1, 5.2, 5.6) run under their services' logins.
func TestStatementsRunUnderTheirServiceLogins(t *testing.T) {
	cases := []struct{ login, what, sql string }{
		{"ka_scheduler_svc", "load monitors on becoming leader", `
			SELECT id, type, target, method, headers_enc, enc_key_id, body, expect_status, keyword, keyword_mode,
			       follow_redirects, timeout_ms, interval_s, regions, quorum, config_version
			FROM monitors WHERE paused_at IS NULL AND deleted_at IS NULL`},
		{"ka_scheduler_svc", "record a probe batch", `
			INSERT INTO probes (id, region, version, last_batch_at) VALUES ('aws:eu-central-1', 'fra', '0.1.0', now())
			ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, last_batch_at = EXCLUDED.last_batch_at`},
		{"ka_api_svc", "dashboard state", `
			SELECT m.id, m.name, s.verdict, s.verdict_since, s.region_status
			FROM monitors m LEFT JOIN monitor_state s ON s.monitor_id = m.id
			WHERE m.user_id = $1 AND m.deleted_at IS NULL`},
		{"ka_api_svc", "24-hour latency chart", `
			SELECT bucket, region, approx_percentile(0.5, latency) AS p50, approx_percentile(0.95, latency) AS p95
			FROM latency_1m WHERE monitor_id = $1 AND bucket > now() - INTERVAL '24 hours' ORDER BY bucket`},
		{"ka_api_svc", "phase waterfall", `
			SELECT scheduled_at, region, ok, dns_ms, connect_ms, tls_ms, ttfb_ms, total_ms, is_anomaly, is_cold_start
			FROM check_results WHERE monitor_id = $1 AND scheduled_at > now() - INTERVAL '1 hour'
			ORDER BY scheduled_at`},
		{"ka_api_svc", "status page uptime bars", `
			SELECT time_bucket(INTERVAL '1 day', bucket) AS day,
			       sum(up + degraded)::float8 / NULLIF(sum(up + degraded + down), 0) AS uptime
			FROM uptime_1h WHERE monitor_id = $1 AND bucket > now() - INTERVAL '90 days'
			GROUP BY day ORDER BY day`},
		{"ka_notifier_svc", "check an incident is still open before an escalation", `
			SELECT id, status FROM incidents WHERE id = $1`},
		{"ka_notifier_svc", "mark an alert delivered", `
			UPDATE outbox SET status = 'DELIVERED', delivered_at = now() WHERE id = $1`},
		{"ka_api_svc", "retry a failed alert", `
			UPDATE outbox SET status = 'PENDING', attempts = 0, next_attempt_at = now(), last_error = NULL
			WHERE id = $1 AND status = 'FAILED'`},
	}
	for _, c := range cases {
		t.Run(c.login+": "+c.what, func(t *testing.T) {
			pool := dbtest.Pool(t)
			ctx := context.Background()
			var args []any
			if strings.Contains(c.sql, "$1") {
				args = []any{"00000000-0000-0000-0000-000000000001"} // any id; the point is that it runs
			}
			err := dbtest.InTx(t, pool, func(tx pgx.Tx) error {
				asRole(t, ctx, tx, c.login)
				return exec(ctx, tx, c.sql, args...)
			})
			if err != nil {
				t.Fatalf("%v", err)
			}
		})
	}
}

// idsOf collects the id column of full rows (SELECT * or RETURNING *).
func idsOf(t *testing.T, rows pgx.Rows) []string {
	t.Helper()
	maps, err := pgx.CollectRows(rows, pgx.RowToMap)
	if err != nil {
		t.Fatal(err)
	}
	ids := make([]string, len(maps))
	for i, m := range maps {
		ids[i] = fmt.Sprintf("%x", m["id"])
	}
	return ids
}
