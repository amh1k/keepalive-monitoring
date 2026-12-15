package scheduler

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

func TestStoreWritesProbesAndEvents(t *testing.T) {
	owner := dbtest.Pool(t)
	st := &Store{Pool: dbtest.PoolAs(t, schedulerRole)}
	ctx := context.Background()
	id := "test:" + uuid()
	marker := uuid()
	t.Cleanup(func() {
		_, _ = owner.Exec(context.Background(), `DELETE FROM probes WHERE id = $1`, id)
		_, _ = owner.Exec(context.Background(), `DELETE FROM system_events WHERE data->>'detail' = $1`, marker)
	})

	t0 := time.Now().UTC().Truncate(time.Millisecond)
	cold := t0.Add(-time.Minute)
	if err := st.UpsertProbes(ctx, []ProbeRow{{ID: id, Region: "fra", Version: "v1", Healthy: true, LastBatchAt: t0.Add(-time.Minute), LastColdStartAt: &cold}}); err != nil {
		t.Fatal(err)
	}
	if err := st.UpsertProbes(ctx, []ProbeRow{{ID: id, Region: "fra", Version: "v2", Healthy: false, LastBatchAt: t0}}); err != nil {
		t.Fatal(err)
	}
	var n int
	var version, health string
	var lastBatch, lastCold time.Time
	err := owner.QueryRow(ctx, `SELECT count(*) OVER (), version, health::text, last_batch_at, last_cold_start_at FROM probes WHERE id = $1`, id).
		Scan(&n, &version, &health, &lastBatch, &lastCold)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 || version != "v2" || health != "UNHEALTHY" || !lastBatch.Equal(t0) || !lastCold.Equal(cold) {
		t.Fatalf("row: n %d version %s health %s last_batch %v last_cold %v", n, version, health, lastBatch, lastCold)
	}

	if err := st.InsertSystemEvents(ctx, []SystemEvent{{Kind: EventProbeUnavailable, Region: "fra", At: t0,
		Data: map[string]any{"probe_id": id, "detail": marker}}}); err != nil {
		t.Fatal(err)
	}
	var kind, region string
	var at time.Time
	var raw []byte
	if err := owner.QueryRow(ctx, `SELECT kind, region, at, data FROM system_events WHERE data->>'detail' = $1`, marker).
		Scan(&kind, &region, &at, &raw); err != nil {
		t.Fatal(err)
	}
	var data map[string]any
	if err := json.Unmarshal(raw, &data); err != nil {
		t.Fatal(err)
	}
	if kind != EventProbeUnavailable || region != "fra" || !at.Equal(t0) || data["probe_id"] != id || data["detail"] != marker {
		t.Fatalf("event %s %s %v %v", kind, region, at, data)
	}
}
