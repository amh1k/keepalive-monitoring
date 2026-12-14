package dbtest

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

func TestPgCode(t *testing.T) {
	if got := PgCode(&pgconn.PgError{Code: "23505"}); got != "23505" {
		t.Errorf("PgCode(PgError 23505) = %q, want 23505", got)
	}
	if got := PgCode(fmt.Errorf("wrapped: %w", &pgconn.PgError{Code: "42501"})); got != "42501" {
		t.Errorf("PgCode(wrapped 42501) = %q, want 42501", got)
	}
	if got := PgCode(errors.New("x")); got != "" {
		t.Errorf("PgCode(plain error) = %q, want empty", got)
	}
}

func TestPgConstraint(t *testing.T) {
	err := fmt.Errorf("wrapped: %w", &pgconn.PgError{Code: "23505", ConstraintName: "rounds_key"})
	if got := PgConstraint(err); got != "rounds_key" {
		t.Errorf("PgConstraint = %q, want rounds_key", got)
	}
	if got := PgConstraint(errors.New("x")); got != "" {
		t.Errorf("PgConstraint(plain error) = %q, want empty", got)
	}
}

// TestHelperURLWithoutEnv is run in a subprocess by TestURLFailsWhenRequiredButMissing.
func TestHelperURLWithoutEnv(t *testing.T) {
	if os.Getenv("KA_DBTEST_HELPER") != "1" {
		t.Skip("helper for TestURLFailsWhenRequiredButMissing")
	}
	URL(t)
}

func TestURLFailsWhenRequiredButMissing(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperURLWithoutEnv$", "-test.v")
	cmd.Env = append(withoutEnv(os.Environ(), URLEnv), RequireEnv+"=1", "KA_DBTEST_HELPER=1")
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected the helper to fail when %s=1 and no URL is set; output:\n%s", RequireEnv, out)
	}
	if !strings.Contains(string(out), URLEnv) {
		t.Errorf("failure output should name %s; got:\n%s", URLEnv, out)
	}
}

func TestURLSkipsWhenNotRequired(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperURLWithoutEnv$", "-test.v")
	cmd.Env = append(withoutEnv(withoutEnv(os.Environ(), URLEnv), RequireEnv), "KA_DBTEST_HELPER=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("expected a skip, not a failure; output:\n%s", out)
	}
	if !strings.Contains(string(out), "SKIP") {
		t.Errorf("expected the helper to be skipped; got:\n%s", out)
	}
}

func withoutEnv(env []string, name string) []string {
	out := env[:0:0]
	for _, kv := range env {
		if !strings.HasPrefix(kv, name+"=") {
			out = append(out, kv)
		}
	}
	return out
}
