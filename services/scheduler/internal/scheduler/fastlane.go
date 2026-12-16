package scheduler

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
	"github.com/amh1k/keepalive-monitoring/pkg/pipeline"
)

// DefaultFastLaneCap is the monthly fast-lane invocation budget when KA_FAST_LANE_MONTHLY_CAP is unset.
const DefaultFastLaneCap = 100_000

const (
	fastLaneKeyTTL = 40 * 24 * time.Hour
	budgetLogEvery = time.Minute
)

// Fast-lane kinds and lanes (fast_lane_rounds_total).
const (
	KindCreated = "created"
	KindBreakIt = "break_it"
	LaneFast    = "fast"
	LaneTick    = "tick"
)

// FastLaneBudget is the global monthly budget of fast-lane Lambda invocations (D60).
type FastLaneBudget struct {
	RDB redis.UniversalClient
	Cap int64
	Now func() time.Time
	Log *slog.Logger

	mu      sync.Mutex
	lastLog time.Time
}

var takeScript = redis.NewScript(`
local n = redis.call('INCRBY', KEYS[1], ARGV[1])
if n == tonumber(ARGV[1]) then redis.call('EXPIRE', KEYS[1], ARGV[2]) end
return n`)

// Take adds invocations to this month's counter (EXPIRE 40 days when the key is new) and reports
// whether the total is within Cap. Redis errors return true and log once per minute.
func (b *FastLaneBudget) Take(ctx context.Context, invocations int) bool {
	if b == nil || b.RDB == nil {
		return true
	}
	now := time.Now
	if b.Now != nil {
		now = b.Now
	}
	limit := b.Cap
	if limit <= 0 {
		limit = DefaultFastLaneCap
	}
	t := now()
	n, err := takeScript.Run(ctx, b.RDB, []string{pipeline.FastLaneKey(t)}, invocations, int64(fastLaneKeyTTL/time.Second)).Int64()
	if err != nil {
		b.mu.Lock()
		if b.lastLog.IsZero() || t.Sub(b.lastLog) >= budgetLogEvery {
			b.lastLog = t
			if b.Log != nil {
				b.Log.Warn("fast-lane budget unavailable; letting the round through", "err", err)
			}
		}
		b.mu.Unlock()
		return true
	}
	return n <= limit
}

// followUp is one monitor's pending break-it rounds.
type followUp struct {
	remaining int
	next      time.Time
}

// followUps holds the pending follow-up rounds per monitor, owned by the leader goroutine. They
// live only in memory: after a failover the normal schedule carries on (D59).
type followUps struct {
	byID  map[string]*followUp
	timer *time.Timer
}

// C is the channel of the earliest due follow-up; nil when none is pending.
func (f *followUps) C() <-chan time.Time {
	if f.timer == nil {
		return nil
	}
	return f.timer.C
}

func (f *followUps) rearm(now time.Time) {
	if f.timer != nil {
		f.timer.Stop()
		f.timer = nil
	}
	var first time.Time
	for _, fu := range f.byID {
		if first.IsZero() || fu.next.Before(first) {
			first = fu.next
		}
	}
	if !first.IsZero() {
		f.timer = time.NewTimer(max(first.Sub(now), 0))
	}
}

func (f *followUps) stop() {
	if f.timer != nil {
		f.timer.Stop()
	}
}

func (r *leaderRun) every() time.Duration {
	if r.cfg.FollowUpEvery > 0 {
		return r.cfg.FollowUpEvery
	}
	return pipeline.FollowUpEvery
}

// fastRound sends one fast-lane round now, or keeps it for the next tick when the monthly budget
// is spent. Its ScheduledAt is its dispatch time in ms.
func (r *leaderRun) fastRound(m Monitor, now time.Time, kind, traceparent string) {
	rd, ok := r.fastLaneRound(m, &kapb.MonitorEvent{Traceparent: traceparent}, now)
	if !ok {
		return
	}
	if r.budget.Take(r.ctx, len(m.Regions)) {
		r.cfg.Metrics.FastLane(kind, LaneFast)
		r.dispatch([]Round{rd}, now, FastLaneDeadline(now, time.Duration(m.TimeoutMs)*time.Millisecond))
		return
	}
	r.cfg.Metrics.FastLane(kind, LaneTick)
	r.deferRound(rd)
}

// deferRound keeps a round for the next tick; one per monitor (the newest).
func (r *leaderRun) deferRound(rd Round) {
	for i := range r.deferred {
		if r.deferred[i].Monitor.ID == rd.Monitor.ID {
			r.deferred[i] = rd
			return
		}
	}
	r.deferred = append(r.deferred, rd)
}

// onFastLane sends a round now (or queues it for the next tick when Take is false), then sets
// min(follow_ups, MaxFollowUps) follow-ups every FollowUpEvery, replacing any pending ones (D59).
func (r *leaderRun) onFastLane(m Monitor, ev *kapb.MonitorEvent, now time.Time) {
	r.fastRound(m, now, KindBreakIt, ev.GetTraceparent())
	n := min(int(ev.GetFollowUps()), pipeline.MaxFollowUps)
	if n <= 0 {
		delete(r.follow.byID, m.ID)
	} else {
		r.follow.byID[m.ID] = &followUp{remaining: n, next: now.Add(r.every())}
	}
	r.follow.rearm(now)
}

// onFollowUps sends every follow-up that is due.
func (r *leaderRun) onFollowUps(now time.Time) {
	for id, fu := range r.follow.byID {
		if fu.next.After(now) {
			continue
		}
		m, ok := r.schedule.Get(id)
		if !ok { // paused or deleted since
			delete(r.follow.byID, id)
			continue
		}
		r.fastRound(m, now, KindBreakIt, "")
		fu.remaining--
		if fu.remaining <= 0 {
			delete(r.follow.byID, id)
		} else {
			fu.next = fu.next.Add(r.every())
		}
	}
	r.follow.rearm(now)
}

// fastLaneRound is a fast-lane round at now. It keeps the event's traceparent, so the API
// request behind it and its results share one trace id (D40).
func (r *leaderRun) fastLaneRound(m Monitor, ev *kapb.MonitorEvent, now time.Time) (Round, bool) {
	tp := ev.GetTraceparent()
	if !pipeline.ValidTraceparent(tp) {
		tp = pipeline.NewTraceparent()
	}
	return r.round(m, time.UnixMilli(now.UnixMilli()), tp)
}
