package evaluator

import (
	"context"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// batchFor assembles a whole batch from stream entries as the Service does, with an empty state.
func batchFor(t *testing.T, cfg MonitorConfig, entries ...*kapb.ResultEntry) *Batch {
	t.Helper()
	a := NewAssembler()
	b := &Batch{}
	for _, pb := range entries {
		e, err := FromStream("1-1", pb, "")
		if err != nil {
			t.Fatal(err)
		}
		ad := a.Add(e)
		b.Results = append(b.Results, StoredResult{Entry: e, Late: ad.Late})
		if ad.New {
			b.NewRounds = append(b.NewRounds, ad.Round)
		}
	}
	for _, r := range a.TakeReady() {
		st, eff, _ := Apply(MonitorState{Verdict: Unknown}, cfg, r)
		b.Applied = append(b.Applied, Applied{Round: r, State: st, Effect: eff, Config: cfg, Known: true})
	}
	return b
}

func TestCommitIsSafeToReplay(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 1)
	store := &Store{Pool: e.pool}
	cfg := MonitorConfig{UserID: user, FailureThreshold: 1, RecoveryThreshold: 2}
	b := batchFor(t, cfg, roundEntries(mon, sched(1), false)...)
	if b.Applied[0].Effect.Open == nil {
		t.Fatal("fixture: the round should open an incident")
	}
	ctx := context.Background()
	fresh, err := store.Commit(ctx, b)
	if err != nil || len(fresh.Fresh) != 3 {
		t.Fatalf("first commit: %d new results, %v", len(fresh.Fresh), err)
	}
	snapshot := func() [5]int {
		return [5]int{
			e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, mon),
			e.count(t, `SELECT count(*) FROM rounds WHERE monitor_id = $1 AND closed_at IS NOT NULL AND verdict = 'DOWN'`, mon),
			e.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND verdict = 'DOWN' AND consecutive_down = 1`, mon),
			e.count(t, `SELECT count(*) FROM incidents WHERE monitor_id = $1`, mon),
			e.count(t, `SELECT count(*) FROM incident_events ev JOIN incidents i ON i.id = ev.incident_id
				WHERE i.monitor_id = $1 AND ev.kind = 'OPENED'`, mon),
		}
	}
	first := snapshot()
	if first != [5]int{3, 1, 1, 1, 1} {
		t.Fatalf("after commit: %v", first)
	}
	fresh, err = store.Commit(ctx, b)
	if err != nil || len(fresh.Fresh) != 0 {
		t.Fatalf("replay: %d new results, %v", len(fresh.Fresh), err)
	}
	if again := snapshot(); again != first {
		t.Fatalf("replay changed rows: %v -> %v", first, again)
	}
}

func TestNulBytesNeverReachPostgres(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	rs := roundEntries(mon, sched(1), false)
	rs[0].Result.ErrorDetail = "bad\x00body\xff!"
	b := batchFor(t, MonitorConfig{UserID: user, FailureThreshold: 2, RecoveryThreshold: 2}, rs...)
	if _, err := (&Store{Pool: e.pool}).Commit(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	var detail string
	if err := e.owner.QueryRow(context.Background(), `SELECT error_detail FROM check_results WHERE monitor_id = $1 AND region = 'fra'`,
		mon).Scan(&detail); err != nil {
		t.Fatal(err)
	}
	if detail != "badbody!" {
		t.Fatalf("error_detail = %q", detail)
	}
}

func TestQueuesBackfillForOldResults(t *testing.T) {
	e := newEnv(t)
	mon, user := e.newMonitor(t, 2)
	at := time.Now().Add(-21 * time.Hour).Truncate(time.Second).UnixMilli()
	b := batchFor(t, MonitorConfig{UserID: user, FailureThreshold: 2, RecoveryThreshold: 2}, streamVote(mon, at, "fra", true))
	t.Cleanup(func() {
		_, _ = e.owner.Exec(context.Background(), `DELETE FROM cagg_backfill WHERE from_at = $1`, time.UnixMilli(at))
	})
	if _, err := (&Store{Pool: e.pool}).Commit(context.Background(), b); err != nil {
		t.Fatal(err)
	}
	if n := e.count(t, `SELECT count(*) FROM cagg_backfill WHERE from_at = $1`, time.UnixMilli(at)); n != 1 {
		t.Fatalf("%d backfill rows, want 1", n)
	}
}
