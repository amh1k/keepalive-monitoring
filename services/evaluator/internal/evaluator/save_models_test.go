package evaluator

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"
)

func TestSaveInBatchesKeepsItsProgress(t *testing.T) {
	var rows modelRows
	for i := range 2*saveBatch + 50 {
		id := fmt.Sprint(i)
		rows.ids, rows.ewma, rows.cusum = append(rows.ids, id), append(rows.ewma, "e"+id), append(rows.cusum, "c"+id)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	saved, err := saveInBatches(ctx, rows, func(ctx context.Context, m modelRows) error {
		if calls++; calls == 2 { // the time is over
			cancel()
			return ctx.Err()
		}
		if m.ewma[0] != "e"+m.ids[0] || m.cusum[len(m.ids)-1] != "c"+m.ids[len(m.ids)-1] {
			t.Error("rows mixed up")
		}
		return nil
	})
	if calls != 2 || !errors.Is(err, context.Canceled) || !slices.Equal(saved, rows.ids[:saveBatch]) {
		t.Fatalf("%d calls, %d saved, %v", calls, len(saved), err)
	}

	// A batch that Postgres refuses doesn't hold up the others.
	calls = 0
	bad := errors.New("bad row")
	saved, err = saveInBatches(context.Background(), rows, func(context.Context, modelRows) error {
		if calls++; calls == 1 {
			return bad
		}
		return nil
	})
	if calls != 3 || !errors.Is(err, bad) || !slices.Equal(saved, rows.ids[saveBatch:]) {
		t.Fatalf("%d calls, %d saved, %v", calls, len(saved), err)
	}
}

func TestLongestUnsavedModelsGoFirst(t *testing.T) {
	now := time.Now()
	states := map[string]*latencyState{
		"new":   {models: Models{}, changed: true, savedAt: now},
		"never": {models: Models{}, changed: true},
		"old":   {models: Models{}, changed: true, savedAt: now.Add(-time.Minute)},
		"same":  {models: Models{}},
	}
	rows, err := encodeChanged(states)
	if err != nil || !slices.Equal(rows.ids, []string{"never", "old", "new"}) {
		t.Fatalf("%v, %v", rows.ids, err)
	}
	if c := states["old"].clone(); !c.savedAt.Equal(states["old"].savedAt) {
		t.Fatal("a clone forgets when it was saved")
	}
}

// --- database test ---

func TestTimedOutSaveIsTriedAgain(t *testing.T) {
	d := newDet(t, DetectionOn)
	d.rounds(t, 0, 3, 120)
	ctx := context.Background()
	tx, err := d.owner.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM monitor_state WHERE monitor_id = $1 FOR UPDATE`, d.mon); err != nil {
		t.Fatal(err)
	}
	d.s.saveModels(ctx, 200*time.Millisecond)
	if !d.s.latency[d.mon].changed {
		t.Fatal("a save that timed out counts as saved")
	}
	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	d.s.saveModels(ctx, saveTimeout)
	if n := d.count(t, `SELECT count(*) FROM monitor_state WHERE monitor_id = $1 AND (ewma->'fra'->>'n')::int = 3`, d.mon); n != 1 || d.s.latency[d.mon].changed {
		t.Fatal("the next save didn't write the models")
	}
}
