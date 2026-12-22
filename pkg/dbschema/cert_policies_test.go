package dbschema

import (
	"context"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

// The migration that adds certificate warnings to existing alert settings touches only the ones that
// report an outage of a real monitor. The test runs the migration file's own UPDATE.
func TestCertExpiryPolicies(t *testing.T) {
	file, err := os.ReadFile("../../migrations/20261223000300_cert_expiry_policies.sql")
	if err != nil {
		t.Fatal(err)
	}
	up, _, found := strings.Cut(string(file), "-- migrate:down")
	if !found || !strings.Contains(up, "UPDATE notification_policies") {
		t.Fatal("the migration has no UPDATE before its down marker")
	}

	err = inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		cases := []struct {
			name      string
			demo      bool
			events    []string
			want      []string
			monitorID string
		}{
			{name: "down and recovered", events: []string{"DOWN", "RECOVERED"}, want: []string{"DOWN", "RECOVERED", "CERT_EXPIRY"}},
			{name: "down only", events: []string{"DOWN"}, want: []string{"DOWN", "CERT_EXPIRY"}},
			{name: "recovered only", events: []string{"RECOVERED"}, want: []string{"RECOVERED"}},
			{name: "already has it", events: []string{"CERT_EXPIRY", "DOWN"}, want: []string{"CERT_EXPIRY", "DOWN"}},
			{name: "demo monitor", demo: true, events: []string{"DOWN", "RECOVERED"}, want: []string{"DOWN", "RECOVERED"}},
		}
		for i, c := range cases {
			id := newMonitor(t, ctx, tx, w.A.user)
			mustExec(t, ctx, tx, `UPDATE monitors SET is_demo = $2 WHERE id = $1`, id, c.demo)
			mustExec(t, ctx, tx, `INSERT INTO notification_policies (monitor_id, channel_id, user_id, events)
			                      VALUES ($1, $2, $3, $4::text[]::notify_event[])`, id, w.A.channel, w.A.user, c.events)
			cases[i].monitorID = id
		}
		// The second run must change nothing.
		for run := 1; run <= 2; run++ {
			mustExec(t, ctx, tx, up)
			for _, c := range cases {
				var got []string
				if err := tx.QueryRow(ctx, `SELECT events::text[] FROM notification_policies WHERE monitor_id = $1`, c.monitorID).Scan(&got); err != nil {
					t.Fatal(err)
				}
				if !slices.Equal(got, c.want) {
					t.Errorf("run %d, %s: events = %v, want %v", run, c.name, got, c.want)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
