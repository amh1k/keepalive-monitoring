// Package dbtest gives integration tests a connection to the dev/CI database.
//
// Tests read the database URL from KA_TEST_DATABASE_URL. When it is unset they are skipped,
// unless KA_REQUIRE_DB=1 (set in CI), in which case they fail: a missing variable must never
// turn into a silently green run.
package dbtest

import (
	"context"
	"errors"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// URLEnv names the variable holding the owner connection string of a migrated database.
	URLEnv = "KA_TEST_DATABASE_URL"
	// RequireEnv, when "1", makes a missing URLEnv a test failure instead of a skip.
	RequireEnv = "KA_REQUIRE_DB"
)

// URL returns the test database URL, skipping or failing t when it is not set.
func URL(t testing.TB) string {
	t.Helper()
	url := os.Getenv(URLEnv)
	if url != "" {
		return url
	}
	if os.Getenv(RequireEnv) == "1" {
		t.Fatalf("%s is not set but %s=1: database tests must run", URLEnv, RequireEnv)
	}
	t.Skipf("%s is not set; skipping database test", URLEnv)
	return ""
}

// Pool opens a connection pool to the test database as its owner and closes it when the test ends.
func Pool(t testing.TB) *pgxpool.Pool {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	pool, err := pgxpool.New(ctx, URL(t))
	if err != nil {
		t.Fatalf("open test database: %v", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Fatalf("connect to test database: %v", err)
	}
	t.Cleanup(pool.Close)
	return pool
}

// InTx runs fn inside a transaction that is always rolled back, so tests leave no data behind.
// It returns fn's error.
func InTx(t testing.TB, pool *pgxpool.Pool, fn func(tx pgx.Tx) error) error {
	t.Helper()
	ctx := context.Background()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	return fn(tx)
}

// PgCode returns the SQLSTATE of a Postgres error (e.g. "23505" for a unique violation),
// or "" when err is not a Postgres error.
func PgCode(err error) string {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok {
		return pgErr.Code
	}
	return ""
}

// PgConstraint returns the name of the constraint a Postgres error reports (unique, foreign key
// and check violations name one), or "" when there is none. Tests assert it so that a row
// refused by some other rule can't make them pass.
func PgConstraint(err error) string {
	if pgErr, ok := errors.AsType[*pgconn.PgError](err); ok {
		return pgErr.ConstraintName
	}
	return ""
}
