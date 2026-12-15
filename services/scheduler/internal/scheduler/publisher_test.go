package scheduler

import (
	"context"
	"math/rand/v2"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// startPublisher runs a publisher on rdb until the test ends.
func startPublisher(t *testing.T, rdb redis.UniversalClient, cfg PublisherConfig) *Publisher {
	t.Helper()
	p := NewPublisher(rdb, cfg, nil)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { p.Run(ctx); close(done) }()
	t.Cleanup(func() { cancel(); <-done })
	return p
}

// proxiedRedis returns a client to the test Redis through a proxy.
func proxiedRedis(t *testing.T) (*redis.Client, *dbtest.Proxy) {
	t.Helper()
	opts, err := redis.ParseURL(dbtest.RedisURL(t))
	if err != nil {
		t.Fatal(err)
	}
	px := dbtest.NewProxy(t, opts.Addr)
	opts.Addr = px.Addr()
	opts.MaxRetries = -1
	opts.DialTimeout = 500 * time.Millisecond
	rdb := redis.NewClient(opts)
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb, px
}

func result(id string) Outgoing {
	return Outgoing{
		Entry:       &kapb.ResultEntry{Source: kapb.ResultEntry_SOURCE_PROBE, Result: &kapb.CheckResult{RoundId: id}},
		Traceparent: pipeline.NewTraceparent(),
	}
}

func receive(p *Publisher, ids ...string) {
	p.Receive(func(int64) []Outgoing {
		out := make([]Outgoing, len(ids))
		for i, id := range ids {
			out[i] = result(id)
		}
		return out
	})
}

type streamEntry struct {
	id string
	e  *kapb.ResultEntry
	tp string
}

func readStream(t *testing.T, rdb *redis.Client, stream string) []streamEntry {
	t.Helper()
	msgs, err := rdb.XRange(context.Background(), stream, "-", "+").Result()
	if err != nil {
		t.Fatal(err)
	}
	out := make([]streamEntry, 0, len(msgs))
	for _, m := range msgs {
		e, tp, err := pipeline.Decode(m.Values)
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, streamEntry{m.ID, e, tp})
	}
	return out
}

func roundIDs(es []streamEntry) []string {
	var ids []string
	for _, s := range es {
		if s.e.GetSource() != kapb.ResultEntry_SOURCE_WATERMARK {
			ids = append(ids, s.e.GetResult().GetRoundId())
		}
	}
	return ids
}

func watermarks(es []streamEntry) int {
	n := 0
	for _, s := range es {
		if s.e.GetSource() == kapb.ResultEntry_SOURCE_WATERMARK {
			n++
		}
	}
	return n
}

func eventually(t *testing.T, within time.Duration, what string, ok func() bool) {
	t.Helper()
	end := time.Now().Add(within)
	for !ok() {
		if time.Now().After(end) {
			t.Fatalf("timed out after %s waiting for %s", within, what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestAppendsResultsAndWatermarks(t *testing.T) {
	rdb := dbtest.Redis(t)
	stream := dbtest.Key(t, "results")
	p := startPublisher(t, rdb, PublisherConfig{Stream: stream, WatermarkEvery: 100 * time.Millisecond})
	receive(p, "a", "b")
	var es []streamEntry
	eventually(t, 3*time.Second, "results then a watermark", func() bool {
		es = readStream(t, rdb, stream)
		return len(es) >= 3 && es[len(es)-1].e.GetSource() == kapb.ResultEntry_SOURCE_WATERMARK &&
			len(roundIDs(es)) == 2
	})
	if got := strings.Join(roundIDs(es), ","); got != "a,b" {
		t.Fatalf("results %s", got)
	}
	var maxReceived int64
	for _, s := range es {
		if s.e.GetSource() == kapb.ResultEntry_SOURCE_WATERMARK {
			if s.e.GetWatermarkMs() < maxReceived {
				t.Fatalf("watermark %d before received %d", s.e.GetWatermarkMs(), maxReceived)
			}
			continue
		}
		if s.tp == "" {
			t.Fatal("no traceparent")
		}
		maxReceived = max(maxReceived, s.e.GetReceivedAtMs())
	}
}

// stampingSink stamps received_at_ms on its entries, like the dispatcher does.
func stampedReceive(p *Publisher, id string) {
	p.Receive(func(at int64) []Outgoing {
		o := result(id)
		o.Entry.ReceivedAtMs = at
		return []Outgoing{o}
	})
}

func TestWatermarkCoversEveryEarlierReceive(t *testing.T) {
	rdb := dbtest.Redis(t)
	stream := dbtest.Key(t, "results")
	p := startPublisher(t, rdb, PublisherConfig{Stream: stream, WatermarkEvery: 50 * time.Millisecond})
	var wg sync.WaitGroup
	for g := range 20 {
		wg.Go(func() {
			for i := range 50 {
				time.Sleep(time.Duration(rand.IntN(120)) * time.Millisecond)
				stampedReceive(p, string(rune('A'+g))+string(rune('0'+i%10)))
			}
		})
	}
	wg.Wait()
	var es []streamEntry
	eventually(t, 5*time.Second, "all 1000 results", func() bool {
		es = readStream(t, rdb, stream)
		return len(roundIDs(es)) == 1000 && es[len(es)-1].e.GetSource() == kapb.ResultEntry_SOURCE_WATERMARK
	})
	if watermarks(es) < 10 {
		t.Fatalf("only %d watermarks", watermarks(es))
	}
	// Every result received before T comes before the WATERMARK T.
	for i, s := range es {
		if s.e.GetSource() != kapb.ResultEntry_SOURCE_WATERMARK {
			continue
		}
		for _, later := range es[i+1:] {
			if later.e.GetSource() != kapb.ResultEntry_SOURCE_WATERMARK && later.e.GetReceivedAtMs() < s.e.GetWatermarkMs() {
				t.Fatalf("result received at %d appended after watermark %d", later.e.GetReceivedAtMs(), s.e.GetWatermarkMs())
			}
		}
	}
}

func TestBuffersWhileRedisIsDownAndFlushesInOrder(t *testing.T) {
	direct := dbtest.Redis(t)
	rdb, px := proxiedRedis(t)
	stream := dbtest.Key(t, "results")
	p := startPublisher(t, rdb, PublisherConfig{Stream: stream, WatermarkEvery: 100 * time.Millisecond})
	eventually(t, 3*time.Second, "a first watermark", func() bool { return watermarks(readStream(t, direct, stream)) > 0 })
	px.Cut()
	before := len(readStream(t, direct, stream))
	receive(p, "1a", "1b")
	time.Sleep(200 * time.Millisecond)
	receive(p, "2a")
	time.Sleep(200 * time.Millisecond)
	receive(p, "3a", "3b")
	time.Sleep(500 * time.Millisecond)
	if n := len(readStream(t, direct, stream)); n != before {
		t.Fatalf("%d entries appended during the outage", n-before)
	}
	px.Restore()
	var es []streamEntry
	eventually(t, 5*time.Second, "the buffered results and a watermark", func() bool {
		es = readStream(t, direct, stream)[before:]
		return len(es) >= 6 && es[len(es)-1].e.GetSource() == kapb.ResultEntry_SOURCE_WATERMARK
	})
	for i, want := range []string{"1a", "1b", "2a", "3a", "3b"} {
		if es[i].e.GetResult().GetRoundId() != want {
			t.Fatalf("entry %d is %v, want %s first, before any watermark", i, es[i].e, want)
		}
	}
	if p.Dropped() != 0 {
		t.Fatalf("dropped %d", p.Dropped())
	}
}

func TestDropsTheOldestWhenTheBufferIsFull(t *testing.T) {
	direct := dbtest.Redis(t)
	rdb, px := proxiedRedis(t)
	stream := dbtest.Key(t, "results")
	px.Cut()
	p := startPublisher(t, rdb, PublisherConfig{Stream: stream, BufferMax: 5, WatermarkEvery: 100 * time.Millisecond})
	for _, id := range []string{"r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"} {
		receive(p, id)
	}
	eventually(t, 3*time.Second, "3 drops", func() bool { return p.Dropped() == 3 })
	px.Restore()
	var es []streamEntry
	eventually(t, 5*time.Second, "the newest 5", func() bool {
		es = readStream(t, direct, stream)
		return len(roundIDs(es)) >= 5
	})
	if got := strings.Join(roundIDs(es), ","); got != "r4,r5,r6,r7,r8" {
		t.Fatalf("appended %s", got)
	}
}

func TestStopsAppendingOverTheEntryBudget(t *testing.T) {
	rdb := dbtest.Redis(t)
	ctx := context.Background()
	stream := dbtest.Key(t, "results")
	for range 10 {
		if err := rdb.XAdd(ctx, &redis.XAddArgs{Stream: stream, Values: map[string]any{"x": "1"}}).Err(); err != nil {
			t.Fatal(err)
		}
	}
	p := startPublisher(t, rdb, PublisherConfig{Stream: stream, MaxEntries: 10, WatermarkEvery: 100 * time.Millisecond})
	receive(p, "a")
	time.Sleep(700 * time.Millisecond)
	if n := rdb.XLen(ctx, stream).Val(); n != 10 {
		t.Fatalf("stream has %d entries over budget", n)
	}
	if err := rdb.XTrimMaxLen(ctx, stream, 0).Err(); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, "the flush", func() bool {
		return strings.Join(roundIDs(readStream(t, rdb, stream)), ",") == "a"
	})
}

func TestStopsAppendingWhenTheOldestEntryIsTooOld(t *testing.T) {
	rdb := dbtest.Redis(t)
	ctx := context.Background()
	stream := dbtest.Key(t, "results")
	if err := rdb.XAdd(ctx, &redis.XAddArgs{Stream: stream, ID: "1000-0", Values: map[string]any{"x": "1"}}).Err(); err != nil {
		t.Fatal(err)
	}
	p := startPublisher(t, rdb, PublisherConfig{Stream: stream, WatermarkEvery: 100 * time.Millisecond})
	receive(p, "a")
	time.Sleep(700 * time.Millisecond)
	if n := rdb.XLen(ctx, stream).Val(); n != 1 {
		t.Fatalf("stream has %d entries", n)
	}
}
