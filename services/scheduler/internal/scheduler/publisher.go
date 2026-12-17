package scheduler

import (
	"context"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// PublisherConfig sets the stream and its limits. Zero values take the defaults.
type PublisherConfig struct {
	Stream         string        // default pipeline.ResultsStream
	MaxEntries     int64         // default 800,000
	MaxAge         time.Duration // default 12 h: the oldest entry's age
	BufferMax      int           // default 10,000
	WatermarkEvery time.Duration // default 1 s
	OnDrop         func(n int)   // called with the number of results dropped by the buffer cap
}

func (c PublisherConfig) withDefaults() PublisherConfig {
	if c.Stream == "" {
		c.Stream = pipeline.ResultsStream
	}
	if c.MaxEntries <= 0 {
		c.MaxEntries = 800_000
	}
	if c.MaxAge <= 0 {
		c.MaxAge = 12 * time.Hour
	}
	if c.BufferMax <= 0 {
		c.BufferMax = 10_000
	}
	if c.WatermarkEvery <= 0 {
		c.WatermarkEvery = time.Second
	}
	return c
}

// budgetCacheFor is how long the stream length and oldest entry time are cached.
const budgetCacheFor = time.Second

// Publisher appends results to the stream in the order they were received, plus a watermark
// every WatermarkEvery. While Redis is unreachable or the stream is over budget, results wait in
// a bounded buffer (spec 6.5.2).
type Publisher struct {
	rdb redis.UniversalClient
	cfg PublisherConfig
	log *slog.Logger
	now func() time.Time

	mu    sync.Mutex // guards queue; held while stamping received_at and while reading T (D12)
	queue []Outgoing
	wake  chan struct{}

	dropped atomic.Int64

	// Owned by Run.
	buffer        []Outgoing
	lastWatermark time.Time
	budgetAt      time.Time
	overBudget    bool
}

// NewPublisher returns a publisher; call Run to start appending.
func NewPublisher(rdb redis.UniversalClient, cfg PublisherConfig, log *slog.Logger) *Publisher {
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	return &Publisher{rdb: rdb, cfg: cfg.withDefaults(), log: log, now: time.Now, wake: make(chan struct{}, 1)}
}

// Receive stamps received_at_ms and queues the entries under the lock Run takes to read the
// watermark time, so every result received before T is appended before marker T (D12).
func (p *Publisher) Receive(build func(receivedAtMs int64) []Outgoing) {
	p.mu.Lock()
	p.queue = append(p.queue, build(p.now().UnixMilli())...)
	p.mu.Unlock()
	select {
	case p.wake <- struct{}{}:
	default:
	}
}

// Dropped returns how many results were dropped because the buffer was full.
func (p *Publisher) Dropped() int64 { return p.dropped.Load() }

// Run appends until ctx is done. Whatever is still buffered then is dropped: the next leader
// re-sends recent slots (D8).
func (p *Publisher) Run(ctx context.Context) {
	ticker := time.NewTicker(p.cfg.WatermarkEvery)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-p.wake:
		case <-ticker.C:
		}
		p.flush(ctx)
	}
}

func (p *Publisher) flush(ctx context.Context) {
	p.mu.Lock()
	t := p.now()
	taken := p.queue
	p.queue = nil
	p.mu.Unlock()

	p.buffer = append(p.buffer, taken...)
	if over := len(p.buffer) - p.cfg.BufferMax; over > 0 {
		p.buffer = append([]Outgoing(nil), p.buffer[over:]...)
		p.dropped.Add(int64(over))
		if p.cfg.OnDrop != nil {
			p.cfg.OnDrop(over)
		}
		p.log.Warn("result buffer full: dropped the oldest results", "dropped", over, "dropped_total", p.Dropped())
	}
	if p.isOverBudget(ctx) {
		return
	}
	if len(p.buffer) > 0 {
		n, err := p.append(ctx, p.buffer)
		p.buffer = p.buffer[n:]
		if len(p.buffer) == 0 {
			p.buffer = nil
		}
		if err != nil {
			if ctx.Err() == nil {
				p.log.Warn("append to the results stream failed: buffering", "err", err, "buffered", len(p.buffer))
			}
			return
		}
	}
	if len(p.buffer) == 0 && t.Sub(p.lastWatermark) >= p.cfg.WatermarkEvery {
		wm := Outgoing{Entry: &kapb.ResultEntry{Source: kapb.ResultEntry_SOURCE_WATERMARK, WatermarkMs: t.UnixMilli()}}
		if _, err := p.append(ctx, []Outgoing{wm}); err != nil {
			if ctx.Err() == nil {
				p.log.Warn("append watermark failed", "err", err)
			}
			return
		}
		p.lastWatermark = t
	}
}

// append pipelines one XADD per entry and returns how many leading entries were appended.
func (p *Publisher) append(ctx context.Context, entries []Outgoing) (int, error) {
	cmds := make([]*redis.StringCmd, 0, len(entries))
	_, _ = p.rdb.Pipelined(ctx, func(pipe redis.Pipeliner) error {
		for _, o := range entries {
			values, err := pipeline.Encode(o.Entry, o.Traceparent)
			if err != nil {
				return err
			}
			cmds = append(cmds, pipe.XAdd(ctx, &redis.XAddArgs{Stream: p.cfg.Stream, ID: "*", Values: values}))
		}
		return nil
	})
	for i, c := range cmds {
		if err := c.Err(); err != nil {
			return i, err
		}
	}
	return len(cmds), nil
}

// isOverBudget reports whether the stream holds MaxEntries or more, or its oldest entry is older
// than MaxAge. The answer is cached for a second; an error counts as over budget.
func (p *Publisher) isOverBudget(ctx context.Context) bool {
	now := p.now()
	if now.Sub(p.budgetAt) < budgetCacheFor {
		return p.overBudget
	}
	over, err := p.checkBudget(ctx, now)
	if err != nil {
		if ctx.Err() == nil {
			p.log.Warn("checking the stream budget failed", "err", err)
		}
		return true // not cached: retry on the next wake-up
	}
	if over && !p.overBudget {
		p.log.Warn("results stream over budget: buffering", "stream", p.cfg.Stream)
	}
	p.budgetAt, p.overBudget = now, over
	return over
}

func (p *Publisher) checkBudget(ctx context.Context, now time.Time) (bool, error) {
	n, err := p.rdb.XLen(ctx, p.cfg.Stream).Result()
	if err != nil {
		return false, err
	}
	if n >= p.cfg.MaxEntries {
		return true, nil
	}
	if n == 0 {
		return false, nil
	}
	first, err := p.rdb.XRangeN(ctx, p.cfg.Stream, "-", "+", 1).Result()
	if err != nil {
		return false, err
	}
	if len(first) == 0 {
		return false, nil
	}
	ms, err := strconv.ParseInt(strings.SplitN(first[0].ID, "-", 2)[0], 10, 64)
	if err != nil {
		return false, err
	}
	return now.Sub(time.UnixMilli(ms)) > p.cfg.MaxAge, nil
}
