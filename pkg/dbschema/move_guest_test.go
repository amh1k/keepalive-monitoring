package dbschema

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
)

// move_guest_monitors re-homes the chosen guest monitors and their incidents, and nothing else.
func TestMoveGuestMonitors(t *testing.T) {
	err := inWorld(t, func(ctx context.Context, tx pgx.Tx, w world) error {
		guest := insertID(t, ctx, tx, `INSERT INTO users (is_guest, guest_expires_at) VALUES (true, now() + interval '1 day') RETURNING id`)
		keep := insertID(t, ctx, tx, `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'keep', 'https://x.io') RETURNING id`, guest)
		drop := insertID(t, ctx, tx, `INSERT INTO monitors (user_id, type, name, target) VALUES ($1, 'HTTP', 'drop', 'https://x.io') RETURNING id`, guest)
		demo := insertID(t, ctx, tx, `INSERT INTO monitors (user_id, type, name, target, is_demo) VALUES ($1, 'HTTP', 'demo', 'https://x.io', true) RETURNING id`, guest)
		mustExec(t, ctx, tx, `INSERT INTO incidents (monitor_id, user_id, first_failure_at) VALUES ($1, $2, now())`, keep, guest)
		mustExec(t, ctx, tx, `SET LOCAL ROLE ka_api`)
		var n int
		if err := tx.QueryRow(ctx, `SELECT move_guest_monitors($1, $2, ARRAY[$3, $4, $5]::uuid[])`, guest, w.A.user, keep, demo, w.A.monitor).Scan(&n); err != nil {
			return err
		}
		mustExec(t, ctx, tx, `RESET ROLE`)
		if n != 1 {
			t.Errorf("moved = %d, want 1 (demo and other users' monitors never move)", n)
		}
		if c := count(t, ctx, tx, `SELECT count(*) FROM monitors WHERE id = $1 AND user_id = $2`, keep, w.A.user); c != 1 {
			t.Error("kept monitor did not move")
		}
		if c := count(t, ctx, tx, `SELECT count(*) FROM incidents WHERE monitor_id = $1 AND user_id = $2`, keep, w.A.user); c != 1 {
			t.Error("its incident did not follow")
		}
		if c := count(t, ctx, tx, `SELECT count(*) FROM monitors WHERE id = ANY(ARRAY[$1, $2]::uuid[]) AND user_id = $3`, drop, demo, guest); c != 2 {
			t.Error("unchosen and demo monitors must stay with the guest")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
