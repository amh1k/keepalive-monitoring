package evaluator

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

func (e *testEnv) deadLetters(t *testing.T) []redis.XMessage {
	t.Helper()
	ms, err := e.rdb.XRange(context.Background(), e.dead, "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	return ms
}

func TestGroupStartsAtTheBeginning(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	e.add(t, roundEntries(mon, sched(1), true)...) // before the group exists
	lead(t, e.service(e.consumer("new")))
	e.waitClosed(t, mon, sched(1))
}

// fullRedis answers XGROUP CREATE like a Redis at its memory limit.
type fullRedis struct{ redis.Hook }

func (fullRedis) DialHook(next redis.DialHook) redis.DialHook { return next }
func (fullRedis) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}
func (fullRedis) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		if cmd.Name() == "xgroup" && strings.EqualFold(fmt.Sprint(cmd.Args()[1]), "create") {
			err := errors.New("OOM command not allowed when used memory > 'maxmemory'")
			cmd.SetErr(err)
			return err
		}
		return next(ctx, cmd)
	}
}

// An evaluator that starts while Redis is full must read the stream: only that makes room again.
func TestStartsWhileRedisIsFull(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	c := e.consumer("new")
	full := redis.NewClient(e.rdb.Options())
	t.Cleanup(func() { _ = full.Close() })
	full.AddHook(fullRedis{})

	onFull := *c
	onFull.RDB = full
	if err := onFull.EnsureGroup(context.Background()); err == nil {
		t.Error("no error although the group doesn't exist and can't be created")
	}
	if err := c.EnsureGroup(context.Background()); err != nil { // the group from before Redis was full
		t.Fatal(err)
	}
	e.add(t, roundEntries(mon, sched(1), true)...)
	lead(t, e.service(&onFull))
	e.waitClosed(t, mon, sched(1))
}

// Re-reading our own pending entries after a failed read must not count as another delivery
// (or a flaky link would dead-letter valid entries), and an entry trimmed away meanwhile is acked.
func TestOwnPendingKeepsDeliveryCountsAndAcksTrimmedEntries(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	ctx := context.Background()
	c := e.consumer("new")
	if err := c.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	ids := e.add(t, roundEntries(mon, sched(1), true)...)
	e.deliverTo(t, "new")
	for range 3 {
		msgs, err := c.OwnPending(ctx, 10)
		if err != nil {
			t.Fatal(err)
		}
		if len(msgs) != 3 || msgs[0].ID != ids[0] || msgs[2].ID != ids[2] {
			t.Fatalf("own pending = %v, want %v", msgs, ids)
		}
	}
	counts, err := c.DeliveryCounts(ctx, ids)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if counts[id] != 1 {
			t.Fatalf("delivery counts = %v, want 1 each", counts)
		}
	}

	if err := e.rdb.XDel(ctx, e.stream, ids[1]).Err(); err != nil {
		t.Fatal(err)
	}
	msgs, err := c.OwnPending(ctx, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 || msgs[0].ID != ids[0] || msgs[1].ID != ids[2] {
		t.Fatalf("own pending after trim = %v", msgs)
	}
	if n := e.pending(t); n != 2 {
		t.Fatalf("%d entries pending, want 2 (the trimmed one acked)", n)
	}
}

func TestUndecodableEntryIsDeadLettered(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	ctx := context.Background()
	bad, err := e.rdb.XAdd(ctx, &redis.XAddArgs{Stream: e.stream, Values: []any{"d", "\xff\xff\xff", "tp", "x"}}).Result()
	if err != nil {
		t.Fatal(err)
	}
	e.add(t, roundEntries(mon, sched(1), true)...)
	lead(t, e.service(e.consumer("new")))
	e.waitClosed(t, mon, sched(1))
	e.waitAcked(t)
	dead := e.deadLetters(t)
	if len(dead) != 1 || dead[0].Values["id"] != bad || dead[0].Values["err"] == "" {
		t.Fatalf("dead letters = %v", dead)
	}
}

func TestHeartbeatFromACityIsDeadLettered(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	hb := streamVote(mon, sched(1), "fra", true)
	hb.Source = kapb.ResultEntry_SOURCE_HEARTBEAT_PING
	ids := e.add(t, hb)
	e.add(t, roundEntries(mon, sched(2), true)...)
	lead(t, e.service(e.consumer("new")))
	e.waitClosed(t, mon, sched(2))
	e.waitAcked(t)
	if dead := e.deadLetters(t); len(dead) != 1 || dead[0].Values["id"] != ids[0] {
		t.Fatalf("dead letters = %v", dead)
	}
}

func TestCrashLoopingEntryIsDeadLetteredAfter5Deliveries(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	ctx := context.Background()
	old := e.consumer("old")
	if err := old.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	ids := e.add(t, streamVote(mon, sched(1), "fra", true))
	if _, err := old.Read(ctx, 10, 10*time.Millisecond); err != nil {
		t.Fatal(err)
	}
	for range 6 {
		if err := e.rdb.XClaim(ctx, &redis.XClaimArgs{Stream: e.stream, Group: pipeline.EvaluatorsGroup, Consumer: "old",
			Messages: ids}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	lead(t, e.service(e.consumer("new")))
	waitFor(t, "dead letter", func() bool { return len(e.deadLetters(t)) == 1 })
	e.waitAcked(t)
	if n := e.count(t, `SELECT count(*) FROM check_results WHERE monitor_id = $1`, mon); n != 0 {
		t.Fatalf("the crash-looping entry was stored")
	}
}

func TestTakeoverFinishesThePreviousLeadersWork(t *testing.T) {
	e := newEnv(t)
	mon, _ := e.newMonitor(t, 2)
	ctx := context.Background()
	old := e.consumer("old")
	if err := old.EnsureGroup(ctx); err != nil {
		t.Fatal(err)
	}
	e.add(t, roundEntries(mon, sched(1), true)...)
	if ms, err := old.Read(ctx, 10, 10*time.Millisecond); err != nil || len(ms) != 3 {
		t.Fatalf("old read %d entries, %v", len(ms), err)
	}
	lead(t, e.service(e.consumer("new")))
	if v, reason, _ := e.waitClosed(t, mon, sched(1)); v != "UP" || reason != ReasonAllReported {
		t.Fatalf("round %s/%s", v, reason)
	}
	e.waitAcked(t)
	waitFor(t, "old consumer forgotten", func() bool {
		cs, err := e.rdb.XInfoConsumers(ctx, e.stream, pipeline.EvaluatorsGroup).Result()
		if err != nil {
			return false
		}
		for _, c := range cs {
			if c.Name == "old" {
				return false
			}
		}
		return true
	})
}

func TestTrimsOnlyAcknowledgedEntries(t *testing.T) {
	e := newEnv(t)
	ctx := context.Background()
	var marks []*kapb.ResultEntry
	for i := range 300 {
		marks = append(marks, watermark(testBase+int64(i)))
	}
	e.add(t, marks...)
	c := e.consumer("new")
	stop, _ := lead(t, e.service(c))
	e.waitAcked(t)
	waitFor(t, "processed entries trimmed", func() bool {
		n, _ := e.rdb.XLen(ctx, e.stream).Result()
		return n < 300
	})
	stop()
	unread := e.add(t, watermark(testBase+1000), watermark(testBase+1001))
	if err := c.Trim(ctx); err != nil {
		t.Fatal(err)
	}
	for _, id := range unread {
		if ms, _ := e.rdb.XRange(ctx, e.stream, id, id).Result(); len(ms) != 1 {
			t.Fatalf("unread entry %s was trimmed", id)
		}
	}
}
