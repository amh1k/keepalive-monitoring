package svc

import (
	"strings"
	"testing"
	"time"
)

func TestRequiredNamesEveryMissingVariable(t *testing.T) {
	t.Setenv("A", "")
	t.Setenv("B", "")
	t.Setenv("C", "set")
	err := Required("A", "B", "C")
	if err == nil {
		t.Fatal("want error")
	}
	if !strings.Contains(err.Error(), "A") || !strings.Contains(err.Error(), "B") || strings.Contains(err.Error(), "C") {
		t.Fatalf("error %q should name A and B only", err)
	}
	if err := Required("C"); err != nil {
		t.Fatal(err)
	}
}

func TestEnvAndDuration(t *testing.T) {
	t.Setenv("X_ENV", "")
	if Env("X_ENV", "def") != "def" {
		t.Fatal("default")
	}
	t.Setenv("X_ENV", "5s")
	if d, err := Duration("X_ENV", time.Second); err != nil || d != 5*time.Second {
		t.Fatal(d, err)
	}
	t.Setenv("X_ENV", "nope")
	if _, err := Duration("X_ENV", time.Second); err == nil || !strings.Contains(err.Error(), "X_ENV") {
		t.Fatal(err)
	}
}
