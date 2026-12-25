// Package dbschema holds tests that prove the rules in migrations/ hold on a real database.
// They run against the database started by `npm run infra:up` (see pkg/dbtest).
//
// The files are grouped by what they protect:
//   - tenancy_test.go:     one user's data never links to, or leaks into, another user's
//   - integrity_test.go:   invalid rows are refused; replayed writes count once
//   - permissions_test.go: each service role has exactly the documented permissions
//   - queries_test.go:     the queries each service runs work under that service's own login
//   - timeseries_test.go:  chunking, compression, retention and roll-ups (incl. late results)
//   - housekeeping_test.go: the cleanup job deletes expired data and nothing else
//   - cert_policies_test.go: a data migration changes the alert settings it is meant to and no others
//
// Most tests run inside a transaction that is rolled back, so they leave nothing behind. The few
// that need committed rows (concurrency, roll-up refreshes) delete them in t.Cleanup.
package dbschema

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

// SQLSTATE codes asserted by the tests.
const (
	foreignKeyViolation   = "23503"
	uniqueViolation       = "23505"
	checkViolation        = "23514"
	insufficientPrivilege = "42501"
)

// account is one user with one of each kind of row they can own.
type account struct {
	user       string
	monitor    string // HTTP monitor; incident below is open on it
	deploy     string
	group      string // incident group
	channel    string // enabled Discord channel
	incident   string // open incident on monitor
	statusPage string
}

// world is two users, A and B, each with a full account. Tests use A as "me" and B as "someone else".
type world struct{ A, B account }

func newWorld(t *testing.T, ctx context.Context, tx pgx.Tx) world {
	t.Helper()
	return world{A: newAccount(t, ctx, tx), B: newAccount(t, ctx, tx)}
}

func newAccount(t *testing.T, ctx context.Context, tx pgx.Tx) account {
	t.Helper()
	var a account
	a.user = insertID(t, ctx, tx,
		`INSERT INTO users (email, password_hash) VALUES ('u-' || gen_random_uuid() || '@test.io', 'h') RETURNING id`)
	a.monitor = newMonitor(t, ctx, tx, a.user)
	a.deploy = insertID(t, ctx, tx,
		`INSERT INTO deploys (user_id, service, version) VALUES ($1, 'api', 'v1') RETURNING id`, a.user)
	a.group = insertID(t, ctx, tx, `INSERT INTO incident_groups (user_id) VALUES ($1) RETURNING id`, a.user)
	a.channel = insertID(t, ctx, tx,
		`INSERT INTO notification_channels (user_id, type, name, config_enc, enc_key_id)
		 VALUES ($1, 'DISCORD', 'alerts', '\x00', 1) RETURNING id`, a.user)
	a.incident = insertID(t, ctx, tx,
		`INSERT INTO incidents (monitor_id, user_id, first_failure_at) VALUES ($1, $2, now()) RETURNING id`,
		a.monitor, a.user)
	a.statusPage = insertID(t, ctx, tx,
		`INSERT INTO status_pages (user_id, slug, title)
		 VALUES ($1, 'p-' || substr(md5(random()::text), 1, 12), 'Status') RETURNING id`, a.user)
	return a
}

// newMonitor adds an HTTP monitor for userID with the default regions (fra, iad, sin).
func newMonitor(t *testing.T, ctx context.Context, tx pgx.Tx, userID string) string {
	t.Helper()
	return insertID(t, ctx, tx,
		`INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'site', 'https://example.com')
		 RETURNING id`, userID)
}

// insertID runs a statement that returns one id and fails the test if it doesn't.
func insertID(t *testing.T, ctx context.Context, tx pgx.Tx, sql string, args ...any) string {
	t.Helper()
	var id string
	if err := tx.QueryRow(ctx, sql, args...).Scan(&id); err != nil {
		t.Fatalf("fixture %q: %v", firstLine(sql), err)
	}
	return id
}

func exec(ctx context.Context, tx pgx.Tx, sql string, args ...any) error {
	_, err := tx.Exec(ctx, sql, args...)
	return err
}

// mustExec runs a setup statement and fails the test if it errors.
func mustExec(t *testing.T, ctx context.Context, tx pgx.Tx, sql string, args ...any) {
	t.Helper()
	if err := exec(ctx, tx, sql, args...); err != nil {
		t.Fatalf("%q: %v", firstLine(sql), err)
	}
}

// count returns a single integer from a query.
func count(t *testing.T, ctx context.Context, tx pgx.Tx, sql string, args ...any) int {
	t.Helper()
	var n int
	if err := tx.QueryRow(ctx, sql, args...).Scan(&n); err != nil {
		t.Fatalf("%q: %v", firstLine(sql), err)
	}
	return n
}

// inWorld runs fn in a rolled-back transaction with a fresh world and returns fn's error.
func inWorld(t *testing.T, fn func(ctx context.Context, tx pgx.Tx, w world) error) error {
	t.Helper()
	pool := dbtest.Pool(t)
	ctx := context.Background()
	return dbtest.InTx(t, pool, func(tx pgx.Tx) error { return fn(ctx, tx, newWorld(t, ctx, tx)) })
}

// expectViolation asserts err is a Postgres error with the given SQLSTATE and constraint name.
// Checking the name matters: a row refused by a different rule must not count as a pass.
func expectViolation(t *testing.T, err error, code, constraint string) {
	t.Helper()
	if err == nil {
		t.Fatalf("statement succeeded; want %s violation of %s", code, constraint)
	}
	if gotCode, gotName := dbtest.PgCode(err), dbtest.PgConstraint(err); gotCode != code || !sameConstraint(gotName, constraint) {
		t.Fatalf("got %s on %q (%v); want %s on %q", gotCode, gotName, err, code, constraint)
	}
}

// chunkPrefix matches the "<n>_" TimescaleDB puts in front of a hypertable's constraint names in
// each chunk: a duplicate in check_results reports "7_check_results_key", not "check_results_key".
var chunkPrefix = regexp.MustCompile(`^[0-9]+_`)

func sameConstraint(got, want string) bool {
	return got == want || chunkPrefix.ReplaceAllString(got, "") == want
}

// expectDenied asserts err is "permission denied".
func expectDenied(t *testing.T, err error) {
	t.Helper()
	if got := dbtest.PgCode(err); got != insufficientPrivilege {
		t.Fatalf("got %q (%v); want permission denied (%s)", got, err, insufficientPrivilege)
	}
}

// asRole switches the rest of the transaction to a database role (e.g. a service login).
func asRole(t *testing.T, ctx context.Context, tx pgx.Tx, role string) {
	t.Helper()
	mustExec(t, ctx, tx, `SELECT set_config('role', $1, true)`, role)
}

// noRows reports whether err means "the query returned nothing".
func noRows(err error) bool { return errors.Is(err, pgx.ErrNoRows) }

// firstLine returns the first non-blank line of a statement, trimmed, for error messages.
func firstLine(s string) string {
	for line := range strings.Lines(s) {
		if line = strings.TrimSpace(line); line != "" {
			return line
		}
	}
	return ""
}
