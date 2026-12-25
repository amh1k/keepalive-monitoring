package evaluator

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
)

func TestReadStreamStats(t *testing.T) {
	rdb := dbtest.Redis(t)
	stream := dbtest.Key(t, "results")
	ctx := context.Background()
	base := time.Now().Add(-time.Hour).UnixMilli()
	ids := make([]string, 5)
	for i := range ids {
		ids[i] = fmt.Sprintf("%d-0", base+int64(i)*1000)
		if err := rdb.XAdd(ctx, &redis.XAddArgs{Stream: stream, ID: ids[i], Values: map[string]any{"d": "x"}}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	const group = "evaluators"
	if err := rdb.XGroupCreate(ctx, stream, group, "0").Err(); err != nil {
		t.Fatal(err)
	}
	if err := rdb.XReadGroup(ctx, &redis.XReadGroupArgs{Group: group, Consumer: "c1", Streams: []string{stream, ">"}, Count: 3}).Err(); err != nil {
		t.Fatal(err)
	}
	if err := rdb.XAck(ctx, stream, group, ids[0]).Err(); err != nil {
		t.Fatal(err)
	}
	now := time.UnixMilli(base + 60_000)
	st, err := ReadStreamStats(ctx, rdb, stream, group, now)
	if err != nil {
		t.Fatal(err)
	}
	if st.Entries != 5 || st.Pending != 2 {
		t.Fatalf("stats %+v", st)
	}
	if want := float64(4000-1000) / 1000; st.LagSeconds != want {
		t.Fatalf("LagSeconds = %v, want %v", st.LagSeconds, want)
	}
	if st.OldestAgeSeconds != 60 {
		t.Fatalf("OldestAgeSeconds = %v", st.OldestAgeSeconds)
	}
	if st.LagKnown && st.Lag != 2 {
		t.Fatalf("Lag = %d", st.Lag)
	}
	if _, err := ReadStreamStats(ctx, rdb, stream, "nobody", now); err == nil {
		t.Fatal("unknown group: no error")
	}
}
