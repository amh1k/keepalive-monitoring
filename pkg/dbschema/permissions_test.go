package dbschema

import (
	"context"
	"fmt"
	"slices"
	"sort"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

var (
	readOnly    = []string{"SELECT"}
	readWrite   = []string{"SELECT", "INSERT", "UPDATE", "DELETE"}
	readInsert  = []string{"SELECT", "INSERT"}
	readInsUpd  = []string{"SELECT", "INSERT", "UPDATE"}
	serviceRole = []string{"ka_api", "ka_scheduler", "ka_evaluator", "ka_notifier"}
)

// documentedPermissions is the table in docs/DATABASE.md section 4.8, as grants. A column-level
// grant is written "UPDATE(column)". Changing a permission means changing the migration, this
// table and the document together.
var documentedPermissions = map[string]map[string][]string{
	"ka_api": {
		"users": readWrite, "user_identities": readWrite, "refresh_tokens": readWrite, "api_tokens": readWrite,
		"oauth_grants": readInsUpd, "oauth_codes": readInsUpd, "oauth_tokens": readInsUpd,
		"monitor_changes": {"SELECT", "INSERT", "UPDATE(undone_at)"}, "app_writes": readInsert,
		"monitors": readWrite, "heartbeats": readWrite,
		"regions": readOnly, "probes": readOnly,
		"notification_channels": readWrite, "notification_policies": readWrite,
		"status_pages": readWrite, "status_page_monitors": readWrite,
		"deploys": readWrite, "monitor_deploy_links": readWrite,
		"monitor_state": readOnly, "incident_groups": readOnly, "rounds": readOnly,
		"regressions": readOnly, "accuracy_measurements": readOnly, "check_results": readOnly,
		"latency_1m": readOnly, "latency_1h": readOnly, "uptime_1h": readOnly,
		"incidents":        {"SELECT", "UPDATE(status)", "UPDATE(acknowledged_at)", "UPDATE(acknowledged_by)", "DELETE"},
		"incident_events":  readInsert,
		"outbox":           {"SELECT", "INSERT", "UPDATE(status)", "UPDATE(attempts)", "UPDATE(next_attempt_at)", "UPDATE(last_error)", "UPDATE(payload)"},
		"alert_deliveries": readOnly, "system_events": readOnly,
		"chaos_sessions": readWrite, "chaos_truth": readInsert,
	},
	"ka_scheduler": {
		"monitors": readOnly, "regions": readOnly,
		"heartbeats":    {"SELECT", "UPDATE(published_ping_at)", "UPDATE(next_due_at)", "UPDATE(schedule_error)", "UPDATE(unjudged_at)"},
		"probes":        readInsUpd,
		"system_events": {"INSERT"},
	},
	"ka_evaluator": {
		"monitors": readOnly, "regions": readOnly,
		"heartbeats":            {"SELECT", "UPDATE(processed_ping_at)"},
		"notification_channels": readOnly, "notification_policies": readOnly,
		"deploys": readOnly, "monitor_deploy_links": readOnly,
		"monitor_state": readInsUpd, "incident_groups": readInsUpd, "incidents": readInsUpd, "rounds": readInsUpd,
		"regressions": readInsert, "accuracy_measurements": readInsert, "system_events": readInsert,
		"incident_events": readInsert, "outbox": readInsert, "cagg_backfill": readInsert,
		"check_results":  {"SELECT", "INSERT", "UPDATE(is_cold_start)"},
		"chaos_sessions": readOnly, "chaos_truth": readOnly,
		"latency_1h": readOnly,
	},
	"ka_notifier": {
		"notification_channels": readOnly,
		"incidents":             {"SELECT(id)", "SELECT(status)"},
		"incident_events":       {"INSERT"},
		"outbox":                {"SELECT", "UPDATE", "DELETE"},
		"alert_deliveries":      readInsert,
	},
}

// Each service role holds exactly the documented permissions: nothing missing (the service would
// break) and nothing extra (least privilege, e.g. after a careless GRANT ALL in a migration).
func TestServiceRolesHaveExactlyTheDocumentedPermissions(t *testing.T) {
	pool := dbtest.Pool(t)
	rows, err := pool.Query(context.Background(), `
		SELECT r.rolname, c.relname, x.privilege_type
		FROM pg_class c
		CROSS JOIN LATERAL aclexplode(c.relacl) x
		JOIN pg_roles r ON r.oid = x.grantee
		WHERE c.relnamespace = 'public'::regnamespace AND r.rolname = ANY ($1)
		UNION ALL
		SELECT r.rolname, c.relname, x.privilege_type || '(' || a.attname || ')'
		FROM pg_attribute a
		JOIN pg_class c ON c.oid = a.attrelid
		CROSS JOIN LATERAL aclexplode(a.attacl) x
		JOIN pg_roles r ON r.oid = x.grantee
		WHERE c.relnamespace = 'public'::regnamespace AND r.rolname = ANY ($1) AND NOT a.attisdropped`, serviceRole)
	if err != nil {
		t.Fatal(err)
	}
	actual := map[string]bool{}
	for rows.Next() {
		var role, table, privilege string
		if err := rows.Scan(&role, &table, &privilege); err != nil {
			t.Fatal(err)
		}
		actual[role+" "+table+" "+privilege] = true
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}

	expected := map[string]bool{}
	for role, tables := range documentedPermissions {
		for table, privileges := range tables {
			for _, p := range privileges {
				expected[role+" "+table+" "+p] = true
			}
		}
	}
	var missing, extra []string
	for k := range expected {
		if !actual[k] {
			missing = append(missing, k)
		}
	}
	for k := range actual {
		if !expected[k] {
			extra = append(extra, k)
		}
	}
	sort.Strings(missing)
	sort.Strings(extra)
	for _, k := range missing {
		t.Errorf("documented but not granted: %s", k)
	}
	for _, k := range extra {
		t.Errorf("granted but not documented: %s", k)
	}
}

// History tables are append-only: no service can change or delete what happened (DATABASE.md 4.8).
// The only exception is the evaluator marking a check as a cold start after the fact.
func TestHistoryTablesAreAppendOnly(t *testing.T) {
	pool := dbtest.Pool(t)
	ctx := context.Background()
	history := []string{"check_results", "incident_events", "alert_deliveries", "chaos_truth"}
	allowed := map[string]bool{"ka_evaluator_svc check_results is_cold_start": true}
	for _, login := range serviceLogins() {
		for _, table := range history {
			for _, privilege := range []string{"UPDATE", "DELETE", "TRUNCATE"} {
				var has bool
				if err := pool.QueryRow(ctx, `SELECT has_table_privilege($1, $2, $3)`, login, table, privilege).Scan(&has); err != nil {
					t.Fatal(err)
				}
				if has {
					t.Errorf("%s can %s %s", login, privilege, table)
				}
			}
			rows, err := pool.Query(ctx, `SELECT attname FROM pg_attribute
			                              WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped
			                                AND has_column_privilege($2, attrelid, attnum, 'UPDATE')`, table, login)
			if err != nil {
				t.Fatal(err)
			}
			columns, err := pgx.CollectRows(rows, pgx.RowTo[string])
			if err != nil {
				t.Fatal(err)
			}
			for _, column := range columns {
				if !allowed[login+" "+table+" "+column] {
					t.Errorf("%s can update %s.%s", login, table, column)
				}
			}
		}
	}
}

// ka_readonly (Grafana, debugging) can read every table and view, and do nothing else. A future
// migration that adds a table without granting it fails here.
func TestReadonlyRoleReadsEverythingAndWritesNothing(t *testing.T) {
	pool := dbtest.Pool(t)
	ctx := context.Background()
	rows, err := pool.Query(ctx, `SELECT relname FROM pg_class
	                              WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm')
	                                AND NOT has_table_privilege('ka_readonly', oid, 'SELECT')`)
	if err != nil {
		t.Fatal(err)
	}
	unreadable, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	for _, table := range unreadable {
		t.Errorf("ka_readonly can't read %s", table)
	}
	var other []string
	rows, err = pool.Query(ctx, `SELECT DISTINCT c.relname || ' ' || x.privilege_type
	                             FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
	                             WHERE c.relnamespace = 'public'::regnamespace
	                               AND x.grantee = 'ka_readonly'::regrole AND x.privilege_type <> 'SELECT'`)
	if err != nil {
		t.Fatal(err)
	}
	if other, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
		t.Fatal(err)
	}
	for _, g := range other {
		t.Errorf("ka_readonly has more than read access: %s", g)
	}
}

// The logins services connect with are plain members of their one group role: no superuser or
// other powerful flags, no grants of their own, and the group roles themselves can't log in.
func TestServiceLoginsAreOnlyMembersOfTheirGroup(t *testing.T) {
	pool := dbtest.Pool(t)
	ctx := context.Background()
	for _, group := range serviceRole {
		login := group + "_svc"
		var canLogin, super, createRole, createDB, bypassRLS, replication, groupCanLogin bool
		if err := pool.QueryRow(ctx, `
			SELECT l.rolcanlogin, l.rolsuper, l.rolcreaterole, l.rolcreatedb, l.rolbypassrls, l.rolreplication, g.rolcanlogin
			FROM pg_roles l, pg_roles g WHERE l.rolname = $1 AND g.rolname = $2`, login, group).
			Scan(&canLogin, &super, &createRole, &createDB, &bypassRLS, &replication, &groupCanLogin); err != nil {
			t.Fatalf("%s: %v (did infra/db/roles.sql run?)", login, err)
		}
		if !canLogin || super || createRole || createDB || bypassRLS || replication {
			t.Errorf("%s: login=%v superuser=%v createrole=%v createdb=%v bypassrls=%v replication=%v; "+
				"want a plain login", login, canLogin, super, createRole, createDB, bypassRLS, replication)
		}
		if groupCanLogin {
			t.Errorf("group role %s can log in; only %s should", group, login)
		}

		rows, err := pool.Query(ctx, `SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid
		                              WHERE m.member = $1::regrole ORDER BY 1`, login)
		if err != nil {
			t.Fatal(err)
		}
		groups, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(groups, []string{group}) {
			t.Errorf("%s is a member of %v; want only %s", login, groups, group)
		}

		var direct int
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) x
		                              WHERE x.grantee = $1::regrole`, login).Scan(&direct); err != nil {
			t.Fatal(err)
		}
		if direct != 0 {
			t.Errorf("%s has %d grant(s) of its own; grants belong on %s", login, direct, group)
		}
	}
}

// Spot checks that run real statements as each service's login, so the grants above are proven
// to take effect through group membership, not just to exist.
func TestForbiddenStatementsAreRefusedForServiceLogins(t *testing.T) {
	cases := []struct{ login, why, sql string }{
		{"ka_api_svc", "only the evaluator writes check results",
			`INSERT INTO check_results (scheduled_at, monitor_id, region, source, probe_id, started_at, received_at, ok)
			 VALUES (now(), gen_random_uuid(), 'fra', 'PROBE', 'p', now(), now(), true)`},
		{"ka_api_svc", "the API may change only the acknowledgement columns of an incident",
			`UPDATE incidents SET summary = 'x' WHERE false`},
		{"ka_api_svc", "only the evaluator closes rounds", `UPDATE rounds SET verdict = 'UP' WHERE false`},
		{"ka_scheduler_svc", "the scheduler marks pings published, not processed",
			`UPDATE heartbeats SET processed_ping_at = now() WHERE false`},
		{"ka_scheduler_svc", "the scheduler never reads accounts", `SELECT count(*) FROM users`},
		{"ka_evaluator_svc", "the evaluator never reads accounts", `SELECT count(*) FROM users`},
		{"ka_evaluator_svc", "incident timelines are append-only", `DELETE FROM incident_events WHERE false`},
		{"ka_notifier_svc", "the notifier sees only an incident's id and status", `SELECT summary FROM incidents`},
		{"ka_notifier_svc", "the notifier never reads monitors", `SELECT count(*) FROM monitors`},
	}
	for _, c := range cases {
		t.Run(fmt.Sprintf("%s: %s", c.login, c.why), func(t *testing.T) {
			pool := dbtest.Pool(t)
			ctx := context.Background()
			err := dbtest.InTx(t, pool, func(tx pgx.Tx) error {
				asRole(t, ctx, tx, c.login)
				return exec(ctx, tx, c.sql)
			})
			expectDenied(t, err)
		})
	}
}

// The scheduler writes when a cron job is next due and why its schedule can't be used, and nothing
// else about it: the API owns the schedule, the pings and armed_at.
func TestSchedulerWritesOnlyItsHeartbeatColumns(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		job := insertID(t, ctx, tx, `
			WITH m AS (INSERT INTO monitors (user_id, type, name, regions) VALUES ($1, 'HEARTBEAT', 'job', '{}') RETURNING id)
			INSERT INTO heartbeats (monitor_id, token_hash, token_prefix, period_s)
			SELECT id, sha256(gen_random_uuid()::text::bytea), 'hb_', 3600 FROM m RETURNING monitor_id`, w.A.user)
		asRole(t, ctx, tx, "ka_scheduler_svc")
		tag, err := tx.Exec(ctx, `UPDATE heartbeats SET next_due_at = now(), schedule_error = 'bad expression', published_ping_at = now(), unjudged_at = now()
		                          WHERE monitor_id = $1`, job)
		if err == nil && tag.RowsAffected() != 1 {
			t.Errorf("updated %d rows, want 1", tag.RowsAffected())
		}
		return err
	})
	if err != nil {
		t.Fatalf("the scheduler can't write its own columns: %v", err)
	}
	for _, set := range []string{"armed_at = now()", "period_s = 60", "cron_expr = NULL", "last_ping_at = now()", "failed_ping_at = now()"} {
		t.Run(set, func(t *testing.T) {
			err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
				asRole(t, ctx, tx, "ka_scheduler_svc")
				return exec(ctx, tx, `UPDATE heartbeats SET `+set+` WHERE false`)
			})
			expectDenied(t, err)
		})
	}
}

// Slowdown detection compares a check with the same hour on earlier days.
func TestEvaluatorReadsLatency1h(t *testing.T) {
	read := func(sql string) error {
		return inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
			asRole(t, ctx, tx, "ka_evaluator_svc")
			return exec(ctx, tx, sql)
		})
	}
	if err := read(`SELECT * FROM latency_1h LIMIT 1`); err != nil {
		t.Fatalf("the evaluator can't read latency_1h: %v", err)
	}
	expectDenied(t, read(`SELECT * FROM latency_1m LIMIT 1`))
}

func serviceLogins() []string {
	out := make([]string, len(serviceRole))
	for i, g := range serviceRole {
		out[i] = g + "_svc"
	}
	return out
}
