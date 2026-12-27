package dbschema

import (
	"context"
	"fmt"
	"sort"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

// tenancyExceptions are links between two user-owned tables that deliberately don't include
// user_id, each with the reason. A new entry needs a review: it is a place where one user's row
// could point at another user's.
var tenancyExceptions = map[string]string{
	"monitors_chaos_session_fk": "a chaos session outlives its guest (its user_id becomes NULL when the " +
		"guest is deleted), so the link can't include user_id; the API only links a monitor to the " +
		"caller's own session",
}

// Every foreign key from one user-owned table (a table with a user_id column) to another must
// include user_id on both sides, so the database itself refuses links between two users' data.
// This checks the whole schema, so a future migration that adds a plain link fails here.
func TestLinksBetweenUsersDataIncludeUserID(t *testing.T) {
	pool := dbtest.Pool(t)
	rows, err := pool.Query(context.Background(), `
		SELECT c.conname, c.conrelid::regclass::text, c.confrelid::regclass::text,
		       EXISTS (SELECT 1
		               FROM unnest(c.conkey, c.confkey) AS k(l, r)
		               JOIN pg_attribute la ON la.attrelid = c.conrelid  AND la.attnum = k.l
		               JOIN pg_attribute ra ON ra.attrelid = c.confrelid AND ra.attnum = k.r
		               WHERE la.attname = 'user_id' AND ra.attname = 'user_id') AS includes_user_id,
		       c.confdeltype = 'n' AS sets_null,
		       pg_get_constraintdef(c.oid) LIKE '%SET NULL (%' AS sets_only_some_columns
		FROM pg_constraint c
		WHERE c.contype = 'f'
		  AND c.connamespace = 'public'::regnamespace
		  AND c.confrelid <> 'users'::regclass
		  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = c.conrelid  AND attname = 'user_id' AND NOT attisdropped)
		  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = c.confrelid AND attname = 'user_id' AND NOT attisdropped)
		ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string]bool{}
	var problems []string
	for rows.Next() {
		var name, from, to string
		var includesUserID, setsNull, setsOnlySome bool
		if err := rows.Scan(&name, &from, &to, &includesUserID, &setsNull, &setsOnlySome); err != nil {
			t.Fatal(err)
		}
		seen[name] = true
		if _, ok := tenancyExceptions[name]; ok {
			continue
		}
		if !includesUserID {
			problems = append(problems, fmt.Sprintf("%s (%s → %s) doesn't include user_id", name, from, to))
		}
		// ON DELETE SET NULL on a key that includes user_id would also clear user_id (NOT NULL),
		// so deleting the target would fail. It must name only the link column: SET NULL (col).
		if includesUserID && setsNull && !setsOnlySome {
			problems = append(problems, fmt.Sprintf("%s (%s → %s) uses ON DELETE SET NULL on user_id too; "+
				"write ON DELETE SET NULL (<link column>)", name, from, to))
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	for name := range tenancyExceptions {
		if !seen[name] {
			problems = append(problems, fmt.Sprintf("exception %s no longer exists; remove it from tenancyExceptions", name))
		}
	}
	sort.Strings(problems)
	for _, p := range problems {
		t.Error(p)
	}
}

// Each link between user-owned rows: allowed within one user, refused across users, by the
// named foreign key.
func TestLinksToAnotherUsersDataAreRefused(t *testing.T) {
	cases := []struct {
		name       string
		constraint string
		// link makes a row owned by `me` that points at a row owned by `to`.
		link func(ctx context.Context, tx pgx.Tx, me, to account) error
	}{
		{"incident on a monitor", "incidents_monitor_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO incidents (monitor_id, user_id, first_failure_at) VALUES ($1, $2, now())`,
					newMonitor(t, ctx, tx, to.user), me.user)
			}},
		{"incident blamed on a deploy", "incidents_suspected_deploy_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO incidents (monitor_id, user_id, first_failure_at, suspected_deploy_id)
				                      VALUES ($1, $2, now(), $3)`, newMonitor(t, ctx, tx, me.user), me.user, to.deploy)
			}},
		{"incident in a group", "incidents_group_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO incidents (monitor_id, user_id, first_failure_at, group_id)
				                      VALUES ($1, $2, now(), $3)`, newMonitor(t, ctx, tx, me.user), me.user, to.group)
			}},
		{"alert to a channel", "outbox_channel_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO outbox (idempotency_key, user_id, channel_id, event_type, payload)
				                      VALUES (gen_random_uuid()::text, $1, $2, 'TEST', '{}')`, me.user, to.channel)
			}},
		{"alert about an incident", "outbox_incident_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO outbox (idempotency_key, user_id, channel_id, incident_id, event_type, payload)
				                      VALUES (gen_random_uuid()::text, $1, $2, $3, 'DOWN', '{}')`, me.user, me.channel, to.incident)
			}},
		{"delivery log entry for a channel", "alert_deliveries_channel_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO alert_deliveries (idempotency_key, user_id, channel_id, attempt, delivered)
				                      VALUES ('k', $1, $2, 1, false)`, me.user, to.channel)
			}},
		{"notification rule for a channel", "notification_policies_channel_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO notification_policies (monitor_id, channel_id, user_id) VALUES ($1, $2, $3)`,
					me.monitor, to.channel, me.user)
			}},
		{"notification rule for a monitor", "notification_policies_monitor_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO notification_policies (monitor_id, channel_id, user_id) VALUES ($1, $2, $3)`,
					to.monitor, me.channel, me.user)
			}},
		{"status page showing a monitor", "status_page_monitors_monitor_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO status_page_monitors (status_page_id, monitor_id, user_id, display_name, position)
				                      VALUES ($1, $2, $3, 'API', 0)`, me.statusPage, to.monitor, me.user)
			}},
		{"monitor added to a status page", "status_page_monitors_status_page_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO status_page_monitors (status_page_id, monitor_id, user_id, display_name, position)
				                      VALUES ($1, $2, $3, 'API', 0)`, to.statusPage, me.monitor, me.user)
			}},
		{"app's change of a monitor", "monitor_changes_monitor_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO monitor_changes (monitor_id, user_id, grant_id, app_name, kind, changes, risky)
				                      VALUES ($1, $2, gen_random_uuid(), 'App', 'PAUSED', '{}', true)`, to.monitor, me.user)
			}},
		{"regression on a monitor", "regressions_monitor_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, before_ms, after_ms)
				                      VALUES ($1, $2, 'fra', now(), 100, 200)`, to.monitor, me.user)
			}},
		{"regression blamed on a deploy", "regressions_deploy_id_user_id_fkey",
			func(ctx context.Context, tx pgx.Tx, me, to account) error {
				return exec(ctx, tx, `INSERT INTO regressions (monitor_id, user_id, region, changepoint_at, before_ms, after_ms, deploy_id)
				                      VALUES ($1, $2, 'fra', now(), 100, 200, $3)`, me.monitor, me.user, to.deploy)
			}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			t.Run("own data is allowed", func(t *testing.T) {
				err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error { return c.link(ctx, tx, w.A, w.A) })
				if err != nil {
					t.Fatalf("linking to my own row failed: %v", err)
				}
			})
			t.Run("another user's data is refused", func(t *testing.T) {
				err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error { return c.link(ctx, tx, w.A, w.B) })
				expectViolation(t, err, foreignKeyViolation, c.constraint)
			})
		})
	}
}

// Deleting a deploy or an incident group clears the link on the incident but keeps the incident
// and its owner. (A plain ON DELETE SET NULL would also clear user_id and make the delete fail.)
func TestDeletingALinkedRowKeepsTheIncident(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		mustExec(t, ctx, tx, `UPDATE incidents SET suspected_deploy_id = $2, group_id = $3 WHERE id = $1`,
			w.A.incident, w.A.deploy, w.A.group)
		mustExec(t, ctx, tx, `DELETE FROM deploys WHERE id = $1`, w.A.deploy)
		mustExec(t, ctx, tx, `DELETE FROM incident_groups WHERE id = $1`, w.A.group)

		var userID string
		var deployID, groupID *string
		if err := tx.QueryRow(ctx, `SELECT user_id, suspected_deploy_id, group_id FROM incidents WHERE id = $1`,
			w.A.incident).Scan(&userID, &deployID, &groupID); err != nil {
			t.Fatalf("the incident should still exist: %v", err)
		}
		if userID != w.A.user || deployID != nil || groupID != nil {
			t.Errorf("got user %s, deploy %v, group %v; want user %s and both links cleared",
				userID, deployID, groupID, w.A.user)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

// Deleting a user removes everything they own, in every table, and nothing of anyone else's.
func TestDeletingAUserRemovesOnlyTheirData(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		mustExec(t, ctx, tx, `INSERT INTO monitor_state (monitor_id) VALUES ($1), ($2)`, w.A.monitor, w.B.monitor)
		tables := userOwnedTables(t, ctx, tx)
		before := ownedRows(t, ctx, tx, tables, w.B.user)

		mustExec(t, ctx, tx, `DELETE FROM users WHERE id = $1`, w.A.user)

		for table, n := range ownedRows(t, ctx, tx, tables, w.A.user) {
			if n != 0 {
				t.Errorf("%s still has %d row(s) of the deleted user", table, n)
			}
		}
		if n := count(t, ctx, tx, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1`, w.A.monitor); n != 0 {
			t.Errorf("monitor_state of the deleted user's monitor survived")
		}
		after := ownedRows(t, ctx, tx, tables, w.B.user)
		for table, n := range before {
			if after[table] != n {
				t.Errorf("%s: the other user's rows changed from %d to %d", table, n, after[table])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func userOwnedTables(t *testing.T, ctx context.Context, tx pgx.Tx) []string {
	t.Helper()
	rows, err := tx.Query(ctx, `SELECT table_name FROM information_schema.columns
	                            WHERE table_schema = 'public' AND column_name = 'user_id'
	                              AND table_name IN (SELECT table_name FROM information_schema.tables
	                                                 WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
	                            ORDER BY 1`)
	if err != nil {
		t.Fatal(err)
	}
	tables, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	return tables
}

func ownedRows(t *testing.T, ctx context.Context, tx pgx.Tx, tables []string, userID string) map[string]int {
	t.Helper()
	out := map[string]int{}
	for _, table := range tables {
		out[table] = count(t, ctx, tx, fmt.Sprintf(`SELECT count(*) FROM %s WHERE user_id = $1`,
			pgx.Identifier{table}.Sanitize()), userID)
	}
	return out
}
