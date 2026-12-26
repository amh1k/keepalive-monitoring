package dbschema

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
)

// Rows that break a rule of the data model are refused, each by the named constraint.
func TestInvalidRowsAreRefused(t *testing.T) {
	cases := []struct {
		name       string
		code       string
		constraint string
		sql        string
		args       func(w world) []any
	}{
		// Accounts
		{"member account without an email", checkViolation, "users_member_email",
			`INSERT INTO users (is_guest, password_hash) VALUES (false, 'h')`, none},
		{"outbox row without a channel that isn't account mail", checkViolation, "outbox_channel_or_account",
			`INSERT INTO outbox (idempotency_key, user_id, event_type, payload) VALUES ('k', $1, 'TEST', '{"kind":"test"}')`, userA},
		{"guest without an expiry", checkViolation, "users_guest_expiry",
			`INSERT INTO users (is_guest) VALUES (true)`, none},
		{"email without an @", checkViolation, "users_email_shape",
			`INSERT INTO users (email, password_hash) VALUES ('not-an-email', 'h')`, none},
		{"same email in different case", uniqueViolation, "users_email_key",
			`INSERT INTO users (email, password_hash) SELECT upper(email), 'h' FROM users WHERE id = $1`, userA},
		{"second Google login for one account", uniqueViolation, "user_identities_one_per_provider",
			`INSERT INTO user_identities (provider, provider_subject, user_id) VALUES ('google', '111', $1), ('google', '222', $1)`, userA},
		{"one Google login on two accounts", uniqueViolation, "user_identities_pkey",
			`INSERT INTO user_identities (provider, provider_subject, user_id) VALUES ('google', '111', $1), ('google', '111', $2)`,
			func(w world) []any { return []any{w.A.user, w.B.user} }},

		// Connected apps: the version before write access only knows the scope 'read', so nothing else may hold it.
		{"app that may write, with the scope of one that reads all", checkViolation, "oauth_grants_limits",
			`INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, access, expires_at) VALUES ($1, 'https://a.example', 'A', '{read}', 'write', now())`, userA},
		{"app that reads chosen monitors, with the scope of one that reads all", checkViolation, "oauth_grants_limits",
			`INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, monitor_ids, expires_at)
			 VALUES ($1, 'https://a.example', 'A', '{read}', ARRAY[gen_random_uuid()], now())`, userA},
		{"app with an empty list of monitors", checkViolation, "oauth_grants_monitor_ids_check",
			`INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, monitor_ids, expires_at)
			 VALUES ($1, 'https://a.example', 'A', '{limited}', '{}', now())`, userA},

		// Monitors
		{"cron job check with a URL", checkViolation, "monitors_target",
			`INSERT INTO monitors (user_id, type, name, target, regions) VALUES ($1, 'HEARTBEAT', 'job', 'https://x.io', '{}')`, userA},
		{"HTTP check without a URL", checkViolation, "monitors_target",
			`INSERT INTO monitors (user_id, type, name) VALUES ($1, 'HTTP', 'site')`, userA},
		{"HTTP check with no regions", checkViolation, "monitors_regions",
			`INSERT INTO monitors (user_id, type, name, target, regions) VALUES ($1, 'HTTP', 'site', 'https://x.io', '{}')`, userA},
		{"quorum larger than the number of regions", checkViolation, "monitors_quorum",
			`INSERT INTO monitors (user_id, type, name, target, regions, quorum)
			 VALUES ($1, 'HTTP', 'site', 'https://x.io', '{fra,iad}', 3)`, userA},
		// The round deadline assumes no check runs longer than 30 s (spec 8.1).
		{"timeout above 30 seconds", checkViolation, "monitors_timeout_ms_check",
			`INSERT INTO monitors (user_id, type, name, target, timeout_ms) VALUES ($1, 'HTTP', 'site', 'https://x.io', 30001)`, userA},
		{"cron job check with both a period and a cron expression", checkViolation, "heartbeats_schedule",
			`WITH m AS (INSERT INTO monitors (user_id, type, name, regions) VALUES ($1, 'HEARTBEAT', 'job', '{}') RETURNING id)
			 INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s, cron_expr)
			 SELECT id, sha256(gen_random_uuid()::text::bytea), 'hb_', 3600, '0 * * * *' FROM m`, userA},
		{"live state that is both up and down", checkViolation, "monitor_state_counters",
			`INSERT INTO monitor_state (monitor_id, consecutive_down, consecutive_up) VALUES ($1, 2, 1)`, monitorA},

		// Rounds and results
		{"round with more failures than votes", checkViolation, "rounds_counts",
			`INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
			 VALUES (now(), $1, '{fra,iad,sin}', 2, now(), 'DOWN', 1, 2, now(), 'DEADLINE')`, monitorA},
		{"round with more votes than regions", checkViolation, "rounds_counts",
			`INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
			 VALUES (now(), $1, '{fra,iad}', 2, now(), 'UP', 3, 0, now(), 'ALL_REPORTED')`, monitorA},
		{"closed round without a verdict", checkViolation, "rounds_closed",
			`INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, closed_at)
			 VALUES (now(), $1, '{fra,iad,sin}', 2, now(), now())`, monitorA},
		{"failed check without an error class", checkViolation, "check_results_error",
			`INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok)
			 VALUES (now(), $1, 'fra', 'PROBE', 'aws:eu-central-1', now(), now(), false)`, monitorA},
		{"backfill range that ends before it starts", checkViolation, "cagg_backfill_range",
			`INSERT INTO cagg_backfill (from_at, to_at) VALUES (now(), now() - INTERVAL '1 hour')`, none},

		// Incidents and alerts
		{"resolved incident without a resolve time", checkViolation, "incidents_resolved",
			`UPDATE incidents SET status = 'RESOLVED' WHERE id = $1`, incidentA},
		{"acknowledged incident without an acknowledge time", checkViolation, "incidents_acknowledged",
			`UPDATE incidents SET status = 'ACKNOWLEDGED' WHERE id = $1`, incidentA},
		{"incident opened before its first failure", checkViolation, "incidents_time_order",
			`INSERT INTO incidents (monitor_id, user_id, first_failure_at, opened_at)
			 SELECT id, user_id, now(), now() - INTERVAL '1 minute' FROM monitors WHERE id = $1`, freshMonitorA},
		{"delivered alert without a delivery time", checkViolation, "outbox_delivered",
			`INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, status)
			 VALUES ('k', $1, $2, 'DOWN', '{}', 'DELIVERED')`, func(w world) []any { return []any{w.A.user, w.A.channel} }},
		{"notification rule for no events", checkViolation, "notification_policies_events",
			`INSERT INTO notification_policies (monitor_id, channel_id, user_id, events) VALUES ($1, $2, $3, '{}')`,
			func(w world) []any { return []any{w.A.monitor, w.A.channel, w.A.user} }},
		{"signing secret on a non-webhook channel", checkViolation, "notification_channels_secret",
			`UPDATE notification_channels SET signing_secret_enc = '\x01' WHERE id = $1`,
			func(w world) []any { return []any{w.A.channel} }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
				return exec(ctx, tx, c.sql, resolve(t, ctx, tx, w, c.args(w))...)
			})
			expectViolation(t, err, c.code, c.constraint)
		})
	}
}

// The valid versions of the rows above are accepted, so the refusals come from the rules and not
// from a broken statement.
func TestValidRowsAreAccepted(t *testing.T) {
	cases := []struct {
		name string
		sql  string
		args func(w world) []any
	}{
		{"guest without an email", `INSERT INTO users (is_guest, guest_expires_at) VALUES (true, now() + INTERVAL '24 hours')`, none},
		{"cron job check with no URL and no regions",
			`WITH m AS (INSERT INTO monitors (user_id, type, name, regions) VALUES ($1, 'HEARTBEAT', 'job', '{}') RETURNING id)
			 INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s)
			 SELECT id, sha256(gen_random_uuid()::text::bytea), 'hb_', 3600 FROM m`, userA},
		{"timeout of exactly 30 seconds",
			`INSERT INTO monitors (user_id, type, name, target, timeout_ms) VALUES ($1, 'HTTP', 'site', 'https://x.io', 30000)`, userA},
		{"closed round with every field",
			`INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at, verdict, reporting, failures, closed_at, close_reason)
			 VALUES (now(), $1, '{fra,iad,sin}', 2, now(), 'DEGRADED', 3, 1, now(), 'ALL_REPORTED')`, monitorA},
		{"failed check with an error class",
			`INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok, error_class)
			 VALUES (now(), $1, 'fra', 'PROBE', 'aws:eu-central-1', now(), now(), false, 'TCP_TIMEOUT')`, monitorA},
		{"resolved incident with a resolve time",
			`UPDATE incidents SET status = 'RESOLVED', resolved_at = now() WHERE id = $1`, incidentA},
		{"delivered alert with a delivery time",
			`INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, status, delivered_at)
			 VALUES ('k', $1, $2, 'DOWN', '{}', 'DELIVERED', now())`, func(w world) []any { return []any{w.A.user, w.A.channel} }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
				return exec(ctx, tx, c.sql, resolve(t, ctx, tx, w, c.args(w))...)
			})
			if err != nil {
				t.Fatalf("valid row refused: %v", err)
			}
		})
	}
}

// Account mail is the only outbox row without a channel, and it always says what it is.
func TestOutboxAccountKinds(t *testing.T) {
	insert := func(t *testing.T, payload string) error {
		return inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			return exec(ctx, tx, `INSERT INTO outbox (idempotency_key, user_id, event_type, payload)
			                      VALUES (gen_random_uuid()::text, $1, 'TEST', $2::text::jsonb)`, w.A.user, payload)
		})
	}
	for _, kind := range []string{"confirm_account", "reset_password", "reset_provider_only", "password_changed", "app_changes"} {
		t.Run(kind, func(t *testing.T) {
			if err := insert(t, `{"kind":"`+kind+`"}`); err != nil {
				t.Fatalf("account mail refused: %v", err)
			}
		})
	}
	for name, payload := range map[string]string{
		"unknown kind": `{"kind":"other"}`, "missing kind": `{}`, "null kind": `{"kind":null}`,
	} {
		t.Run(name, func(t *testing.T) {
			expectViolation(t, insert(t, payload), checkViolation, "outbox_channel_or_account")
		})
	}
}

// A monitor has at most one incident that isn't resolved. The evaluator relies on this to open
// exactly one incident (and send one alert) even when it processes the same failure twice.
func TestOneUnresolvedIncidentPerMonitor(t *testing.T) {
	const openAnother = `INSERT INTO incidents (monitor_id, user_id, first_failure_at) VALUES ($1, $2, now())`

	t.Run("a second open incident is refused", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			return exec(ctx, tx, openAnother, w.A.monitor, w.A.user)
		})
		expectViolation(t, err, uniqueViolation, "incidents_one_open_per_monitor")
	})
	t.Run("an acknowledged incident still counts as open", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			mustExec(t, ctx, tx, `UPDATE incidents SET status = 'ACKNOWLEDGED', acknowledged_at = now() WHERE id = $1`, w.A.incident)
			return exec(ctx, tx, openAnother, w.A.monitor, w.A.user)
		})
		expectViolation(t, err, uniqueViolation, "incidents_one_open_per_monitor")
	})
	t.Run("after resolving, a new incident can open", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			mustExec(t, ctx, tx, `UPDATE incidents SET status = 'RESOLVED', resolved_at = now() WHERE id = $1`, w.A.incident)
			return exec(ctx, tx, openAnother, w.A.monitor, w.A.user)
		})
		if err != nil {
			t.Fatalf("a new incident after the old one resolved was refused: %v", err)
		}
	})
	t.Run("the evaluator's insert skips quietly when one is open", func(t *testing.T) {
		// The exact statement from docs/DATABASE.md section 5.2. Its ON CONFLICT target must match the
		// partial unique index, or Postgres rejects the statement outright.
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			var id string
			err := tx.QueryRow(ctx, `INSERT INTO incidents (monitor_id, user_id, first_failure_at, error_class, failing_regions, summary)
			                         VALUES ($1, $2, now(), 'TCP_TIMEOUT', '{fra,iad}', 'down')
			                         ON CONFLICT (monitor_id) WHERE status <> 'RESOLVED' DO NOTHING
			                         RETURNING id`, w.A.monitor, w.A.user).Scan(&id)
			if !noRows(err) {
				t.Errorf("got id %q, err %v; want no row (the open incident already exists)", id, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	})
}

// Every write the evaluator and notifier make can be replayed after a crash and still count once
// (spec 6.6: entries are acknowledged only after commit, so a crash means they are processed again).
func TestReplayedWritesCountOnce(t *testing.T) {
	t.Run("check result", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			const insert = `INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok)
			                VALUES ('2026-12-11 12:00:00+00', $1, 'fra', 'PROBE', 'aws:eu-central-1', now(), now(), true)`
			mustExec(t, ctx, tx, insert+` ON CONFLICT (monitor_id, scheduled_at, region) DO NOTHING`, w.A.monitor)
			mustExec(t, ctx, tx, insert+` ON CONFLICT (monitor_id, scheduled_at, region) DO NOTHING`, w.A.monitor)
			if n := count(t, ctx, tx, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, w.A.monitor); n != 1 {
				t.Errorf("rows after a replay = %d, want 1", n)
			}
			return exec(ctx, tx, insert, w.A.monitor)
		})
		expectViolation(t, err, uniqueViolation, "check_results_key")
	})
	t.Run("open round", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			const insert = `INSERT INTO rounds (scheduled_at, monitor_id, expected_regions, quorum, deadline_at)
			                VALUES ('2026-12-11 12:00:00+00', $1, '{fra,iad,sin}', 2, '2026-12-11 12:00:40+00')`
			mustExec(t, ctx, tx, insert+` ON CONFLICT (monitor_id, scheduled_at) DO NOTHING`, w.A.monitor)
			mustExec(t, ctx, tx, insert+` ON CONFLICT (monitor_id, scheduled_at) DO NOTHING`, w.A.monitor)
			if n := count(t, ctx, tx, `SELECT count(*) FROM rounds WHERE monitor_id = $1`, w.A.monitor); n != 1 {
				t.Errorf("rows after a replay = %d, want 1", n)
			}
			return exec(ctx, tx, insert, w.A.monitor)
		})
		expectViolation(t, err, uniqueViolation, "rounds_key")
	})
	t.Run("alert in the outbox", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			// The key format the evaluator uses: incidentId:eventType:occurrence:channelId (spec 4.8).
			key := "inc:" + w.A.incident + ":DOWN:0:" + w.A.channel
			const insert = `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload)
			                VALUES ($1, $2, $3, $4, 'DOWN', '{}')`
			mustExec(t, ctx, tx, insert+` ON CONFLICT (idempotency_key) DO NOTHING`, key, w.A.user, w.A.channel, w.A.incident)
			mustExec(t, ctx, tx, insert+` ON CONFLICT (idempotency_key) DO NOTHING`, key, w.A.user, w.A.channel, w.A.incident)
			if n := count(t, ctx, tx, `SELECT count(*) FROM outbox WHERE incident_id = $1`, w.A.incident); n != 1 {
				t.Errorf("rows after a replay = %d, want 1", n)
			}
			return exec(ctx, tx, insert, key, w.A.user, w.A.channel, w.A.incident)
		})
		expectViolation(t, err, uniqueViolation, "outbox_idempotency_key_key")
	})
	t.Run("regression", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			const insert = `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, before_ms, after_ms)
			                VALUES ($1, $2, 'fra', '2026-12-11 12:00:00+00', 100, 200)`
			mustExec(t, ctx, tx, insert, w.A.monitor, w.A.user)
			return exec(ctx, tx, insert, w.A.monitor, w.A.user)
		})
		expectViolation(t, err, uniqueViolation, "regressions_key")
	})
	t.Run("delivery log: failed attempts repeat, success is recorded once", func(t *testing.T) {
		err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			const insert = `INSERT INTO alert_deliveries (idempotency_key, user_id, channel_id, attempt, delivered)
			                VALUES ('key-1', $1, $2, $3, $4)`
			mustExec(t, ctx, tx, insert, w.A.user, w.A.channel, 1, false)
			mustExec(t, ctx, tx, insert, w.A.user, w.A.channel, 2, false)
			mustExec(t, ctx, tx, insert, w.A.user, w.A.channel, 3, true)
			return exec(ctx, tx, insert, w.A.user, w.A.channel, 4, true)
		})
		expectViolation(t, err, uniqueViolation, "alert_deliveries_one_success")
	})
}

// Argument builders for the table-driven tests. freshMonitorA is a placeholder resolved inside the
// transaction: a new monitor of A with no incident yet.
type freshMonitor struct{}

func none(world) []any          { return nil }
func userA(w world) []any       { return []any{w.A.user} }
func monitorA(w world) []any    { return []any{w.A.monitor} }
func incidentA(w world) []any   { return []any{w.A.incident} }
func freshMonitorA(world) []any { return []any{freshMonitor{}} }

func resolve(t *testing.T, ctx context.Context, tx pgx.Tx, w world, args []any) []any {
	t.Helper()
	out := make([]any, len(args))
	for i, a := range args {
		if _, ok := a.(freshMonitor); ok {
			out[i] = newMonitor(t, ctx, tx, w.A.user)
			continue
		}
		out[i] = a
	}
	return out
}
