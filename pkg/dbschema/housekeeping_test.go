package dbschema

import (
	"context"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5"
)

// One rule of the retention table in docs/DATABASE.md section 6. add creates a row whose clock
// (expiry, deletion, delivery…) is `age` in the past and returns its id.
type retentionRule struct {
	what    string
	table   string
	expired string // an age just past the limit: housekeeping deletes the row
	kept    string // an age just inside it: housekeeping keeps the row
	add     func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string
	// children counts rows that belong to the row and must go with it ($1 = the row's id).
	children string
}

// newGrant adds a connected app of user A with one token. expires and revoked are SQL; $2 in them is the age.
func newGrant(t *testing.T, ctx context.Context, tx pgx.Tx, w world, expires, revoked, age string) string {
	t.Helper()
	id := insertID(t, ctx, tx, `INSERT INTO oauth_grants (user_id, client_id, client_name, scopes, expires_at, revoked_at)
	                            VALUES ($1, 'https://app.example.com/a', 'App', '{read}', `+expires+`, `+revoked+`)
	                            RETURNING id::text`, w.A.user, age)
	mustExec(t, ctx, tx, `INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at)
	                      VALUES (sha256(gen_random_uuid()::text::bytea), $1, 'refresh', now() + INTERVAL '30 days')`, id)
	return id
}

var retentionRules = []retentionRule{
	{what: "guest account (and everything it owns)", table: "users", expired: "1 minute", kept: "-1 hour",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			id := insertID(t, ctx, tx, `INSERT INTO users (is_guest, guest_expires_at) VALUES (true, now() - $1::interval)
			                            RETURNING id::text`, age)
			newMonitor(t, ctx, tx, id)
			return id
		},
		children: `SELECT count(*) FROM monitors WHERE user_id = $1::uuid`},
	{what: "deleted monitor", table: "monitors", expired: "30 days 1 minute", kept: "29 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO monitors (user_id, type, name, target, deleted_at)
			                             VALUES ($1, 'HTTP', 'old', 'https://x.io', now() - $2::interval) RETURNING id::text`, w.A.user, age)
		}},
	{what: "refresh token", table: "refresh_tokens", expired: "1 day 1 minute", kept: "23 hours",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
			                             VALUES ($1, gen_random_uuid(), sha256(gen_random_uuid()::text::bytea), now() - $2::interval)
			                             RETURNING id::text`, w.A.user, age)
		}},
	{what: "connected app that wasn't used (and its tokens)", table: "oauth_grants", expired: "1 day 1 minute", kept: "23 hours",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return newGrant(t, ctx, tx, w, "now() - $2::interval", "NULL", age)
		},
		children: `SELECT count(*) FROM oauth_tokens WHERE grant_id = $1::uuid`},
	{what: "connected app that was removed (and its tokens)", table: "oauth_grants", expired: "1 day 1 minute", kept: "23 hours",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return newGrant(t, ctx, tx, w, "now() + INTERVAL '29 days'", "now() - $2::interval", age)
		},
		children: `SELECT count(*) FROM oauth_tokens WHERE grant_id = $1::uuid`},
	{what: "change by an app", table: "monitor_changes", expired: "90 days 1 minute", kept: "89 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO monitor_changes (monitor_id, user_id, grant_id, app_name, kind, changes, risky, at)
			                             VALUES ($1, $2, gen_random_uuid(), 'App', 'PAUSED', '{}', true, now() - $3::interval)
			                             RETURNING id::text`, w.A.monitor, w.A.user, age)
		}},
	{what: "an app's try to change something", table: "app_writes", expired: "1 day 1 minute", kept: "23 hours",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO app_writes (user_id, grant_id, at) VALUES ($1, gen_random_uuid(), now() - $2::interval)
			                             RETURNING id::text`, w.A.user, age)
		}},
	{what: "delivered alert", table: "outbox", expired: "7 days 1 minute", kept: "6 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, status, delivered_at)
			                             VALUES (gen_random_uuid()::text, $1, $2, 'TEST', '{}', 'DELIVERED', now() - $3::interval)
			                             RETURNING id::text`, w.A.user, w.A.channel, age)
		}},
	{what: "delivery log entry", table: "alert_deliveries", expired: "90 days 1 minute", kept: "89 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO alert_deliveries (idempotency_key, user_id, channel_id, attempt, delivered, at)
			                             VALUES (gen_random_uuid()::text, $1, $2, 1, true, now() - $3::interval)
			                             RETURNING id::text`, w.A.user, w.A.channel, age)
		}},
	{what: "resolved incident (and its timeline)", table: "incidents", expired: "1 year 1 minute", kept: "11 months",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			id := insertID(t, ctx, tx, `
				INSERT INTO incidents (monitor_id, user_id, first_failure_at, opened_at, status, resolved_at)
				VALUES ($1, $2, now() - $3::interval - INTERVAL '1 hour', now() - $3::interval - INTERVAL '1 hour',
				        'RESOLVED', now() - $3::interval)
				RETURNING id::text`, w.A.monitor, w.A.user, age)
			mustExec(t, ctx, tx, `INSERT INTO incident_events (incident_id, kind) VALUES ($1, 'OPENED')`, id)
			return id
		},
		children: `SELECT count(*) FROM incident_events WHERE incident_id = $1::uuid`},
	{what: "regression", table: "regressions", expired: "1 year 1 minute", kept: "11 months",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, detected_at, before_ms, after_ms)
			                             VALUES ($1, $2, 'fra', now() - $3::interval, now() - $3::interval, 100, 200)
			                             RETURNING id::text`, w.A.monitor, w.A.user, age)
		}},
	{what: "chaos session (and its recorded truth)", table: "chaos_sessions", expired: "30 days 1 minute", kept: "29 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			id := insertID(t, ctx, tx, `INSERT INTO chaos_sessions (user_id, expires_at) VALUES ($1, now() - $2::interval)
			                            RETURNING id::text`, w.A.user, age)
			mustExec(t, ctx, tx, `INSERT INTO chaos_truth (session_id, mode) VALUES ($1, 'healthy')`, id)
			return id
		},
		children: `SELECT count(*) FROM chaos_truth WHERE session_id = $1::uuid`},
	{what: "system event", table: "system_events", expired: "90 days 1 minute", kept: "89 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO system_events (kind, at) VALUES ('PROBE_UNHEALTHY', now() - $1::interval)
			                             RETURNING id::text`, age)
		}},
	{what: "accuracy measurement", table: "accuracy_measurements", expired: "90 days 1 minute", kept: "89 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO accuracy_measurements (kind, session_id, monitor_id, truth_at, measured_at)
			                             VALUES ('MISSED_OUTAGE', gen_random_uuid(), $1, now() - $2::interval, now() - $2::interval)
			                             RETURNING id::text`, w.A.monitor, age)
		}},
	{what: "deploy", table: "deploys", expired: "180 days 1 minute", kept: "179 days",
		add: func(t *testing.T, ctx context.Context, tx pgx.Tx, w world, age string) string {
			return insertID(t, ctx, tx, `INSERT INTO deploys (user_id, service, version, deployed_at)
			                             VALUES ($1, 'api', 'old', now() - $2::interval) RETURNING id::text`, w.A.user, age)
		}},
}

// The housekeeping job deletes each kind of data exactly when section 6 says, together with what
// belongs to it, and keeps everything else. It runs in a transaction that is rolled back.
func TestHousekeepingDeletesOnlyExpiredData(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		type row struct {
			rule    retentionRule
			id      string
			expired bool
		}
		var rows []row
		for _, r := range retentionRules {
			rows = append(rows, row{r, r.add(t, ctx, tx, w, r.expired), true}, row{r, r.add(t, ctx, tx, w, r.kept), false})
		}
		// Rows no age removes: a member, a live monitor, an alert still to be sent, a failed alert the
		// user can retry, an incident that is still open.
		forever := map[string]string{
			"member account": insertID(t, ctx, tx, `UPDATE users SET created_at = now() - INTERVAL '5 years'
			                                        WHERE id = $1 RETURNING id::text`, w.A.user),
			"live monitor": insertID(t, ctx, tx, `UPDATE monitors SET created_at = now() - INTERVAL '5 years'
			                                      WHERE id = $1 RETURNING id::text`, w.A.monitor),
			"open incident": insertID(t, ctx, tx, `UPDATE incidents SET first_failure_at = now() - INTERVAL '5 years',
			                                       opened_at = now() - INTERVAL '5 years' WHERE id = $1 RETURNING id::text`, w.A.incident),
			"alert waiting to be sent": insertID(t, ctx, tx, `
				INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, created_at)
				VALUES (gen_random_uuid()::text, $1, $2, 'TEST', '{}', now() - INTERVAL '5 years') RETURNING id::text`, w.A.user, w.A.channel),
			"failed alert": insertID(t, ctx, tx, `
				INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload, status, created_at)
				VALUES (gen_random_uuid()::text, $1, $2, 'TEST', '{}', 'FAILED', now() - INTERVAL '5 years') RETURNING id::text`, w.A.user, w.A.channel),
		}
		forever["the other user's data"] = w.B.user

		mustExec(t, ctx, tx, `CALL ka_housekeeping(0, NULL)`)

		exists := func(table, id string) bool {
			return count(t, ctx, tx, fmt.Sprintf(`SELECT count(*) FROM %s WHERE id::text = $1`,
				pgx.Identifier{table}.Sanitize()), id) == 1
		}
		for _, r := range rows {
			gone := !exists(r.rule.table, r.id)
			switch {
			case r.expired && !gone:
				t.Errorf("%s past its limit (%s) was kept", r.rule.what, r.rule.expired)
			case !r.expired && gone:
				t.Errorf("%s within its limit (%s) was deleted", r.rule.what, r.rule.kept)
			}
			if r.expired && r.rule.children != "" {
				if n := count(t, ctx, tx, r.rule.children, r.id); n != 0 {
					t.Errorf("%s: %d row(s) belonging to it survived", r.rule.what, n)
				}
			}
		}
		tables := map[string]string{"member account": "users", "live monitor": "monitors", "open incident": "incidents",
			"alert waiting to be sent": "outbox", "failed alert": "outbox", "the other user's data": "users"}
		for what, id := range forever {
			if !exists(tables[what], id) {
				t.Errorf("%s was deleted", what)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Deploys go after 180 days. An incident that named one as its suspected cause outlives it.
func TestHousekeepingDeletesOldDeploys(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		deploy := func(age string) string {
			return insertID(t, ctx, tx, `INSERT INTO deploys (user_id, service, version, deployed_at)
			                             VALUES ($1, 'api', 'v0', now() - $2::interval) RETURNING id`, w.A.user, age)
		}
		old, recent := deploy("181 days"), deploy("179 days")
		mustExec(t, ctx, tx, `UPDATE incidents SET suspected_deploy_id = $1 WHERE id = $2`, old, w.A.incident)

		mustExec(t, ctx, tx, `CALL ka_housekeeping(0, NULL)`)

		if n := count(t, ctx, tx, `SELECT count(*) FROM deploys WHERE id = $1`, old); n != 0 {
			t.Error("a deploy from 181 days ago was kept")
		}
		if n := count(t, ctx, tx, `SELECT count(*) FROM deploys WHERE id::text = ANY ($1)`, []string{recent, w.A.deploy}); n != 2 {
			t.Errorf("%d of 2 recent deploys left", n)
		}
		if n := count(t, ctx, tx, `SELECT count(*) FROM incidents WHERE id = $1 AND suspected_deploy_id IS NULL`, w.A.incident); n != 1 {
			t.Error("the incident went with its suspected deploy, or still names it")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
